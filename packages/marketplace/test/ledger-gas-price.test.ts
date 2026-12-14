// SPDX-License-Identifier: Apache-2.0
/**
 * The gas price a landed batch's receipt gave, in the seller's ledger
 * (ledger.ts): kept with the batch, read back from disk, and kept when its
 * epoch is pruned to a summary. A batch landed without one, as by an earlier
 * release, or with one that is not a whole number of wei, has none.
 */
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { SellerLedger, type ServedCall } from '../src/index.js';

const SUB = ethers.id('subscription');

function call(n: number, epoch: number): ServedCall {
  const requestDigest = ethers.id(`call ${n} in ${epoch}`);
  return {
    requestDigest, subscriptionId: SUB, budgetIndex: 0, epoch,
    request: { subscriptionId: SUB, serviceId: ethers.id('service'), seller: '7', nonce: String(n), pricePerUnit: '10', maxUnits: '100', maxValueWei: '1000', issuedAt: 1, expiry: 601 },
    signature: `0x${'11'.repeat(64)}`,
    receipt: { requestDigest, resultCommitment: ethers.id('synthetic answer'), units: '20', valueWei: '200', completedAt: 2 },
    receiptSignature: `0x${'22'.repeat(65)}`,
    result: { content: 'synthetic answer' },
  };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-ledger-gas-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function loaded(): Promise<SellerLedger> {
  const ledger = new SellerLedger(dir);
  await ledger.load();
  return ledger;
}

/** Serve two calls in `epoch` and send them as batch `batchId`; their digests. */
async function sent(ledger: SellerLedger, batchId: string, epoch: number, from: number): Promise<string[]> {
  const calls = [from, from + 1].map((n) => call(n, epoch));
  for (const c of calls) await ledger.recordServed(c);
  const digests = calls.map((c) => c.requestDigest);
  await ledger.recordSent({ batchId, epoch, at: 10, hash: ethers.id(batchId), wallet: ethers.ZeroAddress, nonce: from, digests });
  return digests;
}

describe("a landed batch's gas price in the seller's ledger", () => {
  it('is kept with the batch, read back from disk, and kept when its epoch is pruned to a summary', async () => {
    const ledger = await loaded();
    const counted = (digests: string[]) => Object.fromEntries(digests.map((d) => [d, '200']));
    const priced = await sent(ledger, 'priced', 5, 0);
    await ledger.recordLanded('priced', { hash: ethers.id('priced'), blockNumber: 9, gasUsed: 90_000n, gasPrice: 1_500_000_000n }, priced, counted(priced));
    const unpriced = await sent(ledger, 'unpriced', 5, 2);
    await ledger.recordLanded('unpriced', { hash: ethers.id('unpriced'), blockNumber: 9, gasUsed: 90_000n }, unpriced, counted(unpriced));
    expect(ledger.batch('priced')).toMatchObject({ state: 'landed', gasUsed: '90000', gasPrice: '1500000000' });
    expect(ledger.batch('unpriced')).toMatchObject({ state: 'landed', gasUsed: '90000' });
    expect(ledger.batch('unpriced')).not.toHaveProperty('gasPrice');

    const reread = await loaded();
    const gasPrices = (l: SellerLedger) => l.epochReport(5).batches.map((b) => [b.batchId, b.gasPrice]);
    expect(gasPrices(reread)).toEqual([['priced', '1500000000'], ['unpriced', undefined]]);
    await reread.prune(6);
    expect(reread.epochReport(5).summary).toMatchObject({ landedValue: '800', counted: '800' });
    expect(gasPrices(reread)).toEqual([['priced', '1500000000'], ['unpriced', undefined]]);
    expect(gasPrices(await loaded())).toEqual([['priced', '1500000000'], ['unpriced', undefined]]);
  });

  it('has none where the journal gives one that is not a whole number of wei', async () => {
    const ledger = await loaded();
    const digests = await sent(ledger, 'odd', 5, 0);
    await appendFile(join(dir, 'seller-ledger.jsonl'), `${JSON.stringify({
      type: 'landed', batchId: 'odd', tx: { hash: ethers.id('odd'), blockNumber: 9, gasUsed: '90000', gasPrice: '1.5 gwei' }, digests, counted: {},
    })}\n`);
    const reread = await loaded();
    expect(reread.batch('odd')).toMatchObject({ state: 'landed', gasUsed: '90000' });
    expect(reread.batch('odd')).not.toHaveProperty('gasPrice');
  });
});
