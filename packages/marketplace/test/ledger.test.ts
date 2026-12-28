// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's ledger on its own: each state a receipt goes through, the value
 * a budget has not landed, a batch's record from its send to its landing,
 * how a budget counts a receipt around its landing, and pruning an ended epoch
 * to its summary and the batches that landed, read back from disk.
 */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { Journal, SellerLedger, type ServedCall } from '../src/index.js';

const SUB = ethers.id('subscription');
const OTHER = ethers.id('another subscription');

function call(n: number, epoch = 5, subscriptionId = SUB): ServedCall {
  const requestDigest = ethers.id(`call ${n} of ${subscriptionId} in ${epoch}`);
  return {
    requestDigest, subscriptionId, budgetIndex: 0, epoch,
    request: { subscriptionId, serviceId: ethers.id('service'), seller: '7', nonce: String(n), pricePerUnit: '10', maxUnits: '100', maxValueWei: '1000', issuedAt: 1, expiry: 601 },
    signature: `0x${'11'.repeat(64)}`,
    receipt: { requestDigest, resultCommitment: ethers.id('synthetic answer'), units: '20', valueWei: '200', completedAt: 2 },
    receiptSignature: `0x${'22'.repeat(65)}`,
    result: { content: 'synthetic answer' },
  };
}

let dir: string;
let ledger: SellerLedger;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-ledger-'));
  ledger = new SellerLedger(dir);
  await ledger.load();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});
async function readBack(): Promise<SellerLedger> {
  const reread = new SellerLedger(dir);
  await reread.load();
  return reread;
}

describe("the seller's ledger", () => {
  it('follows each receipt from served to landed, refused or missed, and what a budget has not landed', async () => {
    const calls = [0, 1, 2, 3, 4].map((n) => call(n));
    for (const c of calls) await ledger.recordServed(c);
    expect(ledger.nonceUsed(SUB, '3')).toBe(true);
    expect(ledger.nonceUsed(SUB, '9')).toBe(false);
    expect(ledger.nonceUsed(OTHER, '0')).toBe(false);
    expect(ledger.unlanded(SUB, 0)).toBe(1_000n);

    const digests = calls.slice(0, 3).map((c) => c.requestDigest);
    await ledger.recordSent({ batchId: 'b1', epoch: 5, at: 10, hash: ethers.id('tx'), wallet: ethers.ZeroAddress, nonce: 4, digests });
    await ledger.recordSpeedup('b1', ethers.id('faster'));
    expect(ledger.pendingBatches()).toMatchObject([{ batchId: 'b1', hashes: [ethers.id('tx'), ethers.id('faster')], items: 3, state: 'sent' }]);
    // Sent still counts against the budget; landed does not.
    expect(ledger.unlanded(SUB, 0)).toBe(1_000n);
    await ledger.recordLanded('b1', { hash: ethers.id('faster'), blockNumber: 9, gasUsed: 90_000n }, digests, { [digests[0]!]: '200', [digests[1]!]: '100' });
    expect(ledger.unlanded(SUB, 0)).toBe(400n);
    expect(ledger.batch('b1')).toMatchObject({ state: 'landed', txHash: ethers.id('faster'), blockNumber: 9, gasUsed: '90000', value: '600', counted: '300' });

    await ledger.recordRefused(calls[3]!.requestDigest, 'OutsideTime');
    await ledger.recordMissed([calls[4]!.requestDigest]);
    // Nothing to record, and receipts the ledger never had: no change.
    await ledger.recordLanded(null, null, []);
    await ledger.recordMissed([]);
    await ledger.recordMissed([ethers.id('unknown')]);
    await ledger.recordReverted('unknown batch');
    expect(ledger.stateOf(calls[3]!.requestDigest)).toBe('refused');
    expect(ledger.stateOf(ethers.id('unknown'))).toBeUndefined();
    expect(ledger.unlanded(SUB, 0)).toBe(0n);
    expect(ledger.epochReport(5).summary).toEqual({
      epoch: 5, counts: { served: 0, sent: 0, landed: 3, refused: 1, missed: 1 }, heldValue: '0', landedValue: '600', counted: '300',
    });
  });

  it('puts the receipts of a batch that reverted back to served, and keeps those that landed meanwhile', async () => {
    const calls = [0, 1].map((n) => call(n));
    for (const c of calls) await ledger.recordServed(c);
    await ledger.recordSent({ batchId: 'b1', epoch: 5, at: 10, hash: ethers.id('tx'), wallet: ethers.ZeroAddress, nonce: null, digests: calls.map((c) => c.requestDigest) });
    await ledger.recordLanded(null, null, [calls[0]!.requestDigest]);
    await ledger.recordReverted('b1');
    expect(calls.map((c) => ledger.stateOf(c.requestDigest))).toEqual(['landed', 'served']);
    expect(ledger.inState('served', 5)).toEqual([calls[1]]);
    expect(ledger.inState('served', 6)).toEqual([]);
    expect(ledger.batch('b1')!.state).toBe('reverted');
    expect(ledger.unlanded(SUB, 0)).toBe(200n);
  });

  it('prunes ended epochs with no batch still sent to a summary and their landed and reverted batches, and reads them back', async () => {
    const old = [0, 1, 2, 3].map((n) => call(n, 4));
    const pending = call(0, 5, OTHER);
    const current = call(9, 6);
    for (const c of [...old, pending, current]) await ledger.recordServed(c);
    await ledger.recordSent({ batchId: 'landed', epoch: 4, at: 10, hash: ethers.id('tx 1'), wallet: ethers.ZeroAddress, nonce: 1, digests: [old[0]!.requestDigest] });
    await ledger.recordSpeedup('landed', ethers.id('tx 2'));
    await ledger.recordLanded('landed', { hash: ethers.id('tx 2'), blockNumber: 3, gasUsed: 70_000n }, [old[0]!.requestDigest], { [old[0]!.requestDigest]: '200' });
    await ledger.recordSent({ batchId: 'reverted', epoch: 4, at: 11, hash: ethers.id('tx 3'), wallet: ethers.ZeroAddress, nonce: 2, digests: [old[1]!.requestDigest] });
    await ledger.recordReverted('reverted');
    await ledger.recordLanded(null, null, [old[1]!.requestDigest]);
    await ledger.recordRefused(old[2]!.requestDigest, 'BadSignature');
    await ledger.recordMissed([old[3]!.requestDigest]);
    // Epoch 5 has a batch still sent: it stays as it is.
    await ledger.recordSent({ batchId: 'pending', epoch: 5, at: 12, hash: ethers.id('tx 4'), wallet: ethers.ZeroAddress, nonce: 3, digests: [pending.requestDigest] });

    const before = ledger.epochReport(4);
    await ledger.prune(6);
    expect(ledger.epochReport(4)).toEqual({
      summary: before.summary,
      batches: [
        expect.objectContaining({ batchId: 'landed', digests: [], items: 1, hashes: [ethers.id('tx 1'), ethers.id('tx 2')], counted: '200' }),
        // A reverted batch is kept too, with the value it would have landed.
        expect.objectContaining({ batchId: 'reverted', state: 'reverted', digests: [], items: 1, value: '200' }),
      ],
    });
    expect(before.summary.counts).toEqual({ served: 0, sent: 0, landed: 2, refused: 1, missed: 1 });
    expect(ledger.served(old[0]!.requestDigest)).toBeUndefined();
    expect(ledger.stateOf(pending.requestDigest)).toBe('sent');
    expect(ledger.served(current.requestDigest)).toEqual(current);
    // Once pruned, a later prune keeps the summary and changes nothing else.
    await ledger.prune(6);
    const lines = (await readFile(join(dir, 'seller-ledger.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l).type);
    expect(lines).toEqual(['summary', 'served', 'served', 'sent']);

    const reread = new SellerLedger(dir);
    await reread.load();
    expect(reread.epochReport(4)).toEqual(ledger.epochReport(4));
    expect(reread.pendingBatches().map((b) => b.batchId)).toEqual(['pending']);
    expect(reread.nonceUsed(SUB, '9')).toBe(true);
    expect(reread.nonceUsed(SUB, '1')).toBe(false);
    // Now it lands, and epoch 5 goes too.
    await reread.recordLanded('pending', { hash: ethers.id('tx 4'), blockNumber: 5, gasUsed: 70_000n }, [pending.requestDigest], { [pending.requestDigest]: '200' });
    await reread.prune(6);
    expect(reread.epochReport(5).summary.counts.landed).toBe(1);
    expect(reread.epochReport(4).summary).toEqual(before.summary);
  });
});

describe('a receipt around its landing', () => {
  const MINUTE = 60_000;
  let clock: number;
  beforeEach(() => {
    clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  /** What a budget whose balance is 1,000 says to calls of 700, 900 and 1,001, beside a receipt of 200. */
  const says = (of: SellerLedger, subscriptionId = SUB, before: readonly ServedCall[] = [], has?: ReadonlySet<string>) => [700n, 900n, 1_001n].map((maxValueWei) => {
    const asked = { requestDigest: ethers.id('next'), subscriptionId, budgetIndex: 0, maxValueWei };
    const answer = !has ? of.hold(asked, 1_000n, before) : of.holdBy(asked, [{ left: 1_000n, has }], before) ? 'held' : 'short';
    of.letGo(asked);
    return answer;
  });
  const OWED = ['held', 'short', 'short'];
  /** The balance may have the receipt or not: it is not recorded as landed yet, or was lately. */
  const UNDER_WAY = ['held', 'landing', 'short'];
  const LATELY = ['held', 'unsure', 'short'];
  const LONG_AGO = ['held', 'held', 'short'];

  it('counts as owed until its landing is on disk, and from then on as one that landed lately, for ten minutes', async () => {
    const { requestDigest } = call(0);
    await ledger.recordServed(call(0));
    expect(says(ledger)).toEqual(OWED);
    // The disk is full, and nothing has changed.
    const append = vi.spyOn(Journal.prototype, 'append').mockRejectedValueOnce(new Error('no space left on the disk'));
    await expect(ledger.recordLanded(null, null, [requestDigest])).rejects.toThrow('no space left');
    expect([ledger.stateOf(requestDigest), says(ledger)]).toEqual(['served', OWED]);
    // It is written, which takes a while.
    let written!: () => void;
    append.mockImplementationOnce(() => new Promise<void>((resolve) => { written = resolve; }));
    const recorded = ledger.recordLanded(null, null, [requestDigest]);
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    clock += MINUTE;
    expect([ledger.stateOf(requestDigest), says(ledger)]).toEqual(['served', OWED]);
    written();
    await recorded;
    expect([ledger.stateOf(requestDigest), says(ledger)]).toEqual(['landed', LATELY]);
    clock += 10 * MINUTE;
    expect(says(ledger)).toEqual(LONG_AGO);
  });

  it('is one that a balance may have already while its own batch is under way, and no other', async () => {
    const [mine, next, theirs] = [call(0), call(1), call(0, 5, OTHER)];
    const send = (batchId: string, { requestDigest }: ServedCall) =>
      ledger.recordSent({ batchId, epoch: 5, at: 10, hash: ethers.id(batchId), wallet: ethers.ZeroAddress, nonce: 1, digests: [requestDigest] });
    for (const c of [mine, theirs]) await ledger.recordServed(c);
    await send('theirs', theirs);
    expect([says(ledger), says(ledger, OTHER)]).toEqual([OWED, UNDER_WAY]);
    await send('mine', mine);
    expect([ledger, await readBack()].map((l) => says(l))).toEqual([UNDER_WAY, UNDER_WAY]);
    // A read at one block then tells: the balance lacks it, or has it.
    expect([new Set<string>(), new Set([mine.requestDigest])].map((used) => says(ledger, SUB, [], used))).toEqual([OWED, LONG_AGO]);
    // Another of the budget's, in no batch, is owed either way: 800 is there at most.
    await ledger.recordServed(next);
    const most = (maxValueWei: bigint) => ledger.hold({ requestDigest: ethers.id('next'), subscriptionId: SUB, budgetIndex: 0, maxValueWei }, 1_000n, []);
    expect([800n, 801n].map(most)).toEqual(['landing', 'short']);
    await ledger.recordRefused(next.requestDigest, 'OutsideTime');
    // Seen landed by its nonce before its batch is known to have reverted, it counts once.
    await ledger.recordLanded(null, null, [mine.requestDigest]);
    expect(says(ledger)).toEqual(LATELY);
    await ledger.recordReverted('theirs');
    expect(says(ledger, OTHER)).toEqual(OWED);
  });

  it('is owed beside each balance that lacks it, and a call is held only where every one covers it', async () => {
    const mine = call(0);
    await ledger.recordServed(mine);
    // By the first 800 is left, and by the second 700.
    const balances = [{ left: 1_000n, has: new Set<string>() }, { left: 700n, has: new Set([mine.requestDigest]) }];
    const holds = (name: string, maxValueWei: bigint, by = balances) => ledger.holdBy({ requestDigest: ethers.id(name), subscriptionId: SUB, budgetIndex: 0, maxValueWei }, by, []);
    expect([holds('a', 701n), holds('a', 701n, [...balances].reverse()), ledger.owed(SUB, 0)]).toEqual([false, false, 200n]);
    // What the first takes is gone for the next, by either.
    expect([holds('a', 300n), holds('b', 401n), holds('b', 400n), holds('c', 1n), ledger.owed(SUB, 0)]).toEqual([true, false, true, false, 900n]);
  });

  it('stays one that landed lately for a read that began while it was, and counts once', async () => {
    const [landed, elsewhere] = [call(0), call(0, 5, OTHER)];
    for (const c of [landed, elsewhere]) {
      await ledger.recordServed(c);
      await ledger.recordLanded(null, null, [c.requestDigest]);
    }
    const before = ledger.landedLately(SUB, 0);
    expect(before).toEqual([landed]);
    expect(says(ledger, SUB, before)).toEqual(LATELY);
    clock += 10 * MINUTE;
    expect([says(ledger), says(ledger, SUB, before)]).toEqual([LONG_AGO, LATELY]);
    // A read at one block then tells: the balance lacks it, or has it.
    expect(ledger.receiptsOf(SUB, 0, before)).toEqual([{ call: landed, state: 'landed' }]);
    expect([new Set<string>(), new Set([landed.requestDigest])].map((used) => says(ledger, SUB, before, used))).toEqual([OWED, LONG_AGO]);
    // One that lands before that read ends counts beside it.
    const during = call(1);
    await ledger.recordServed(during);
    await ledger.recordLanded(null, null, [during.requestDigest]);
    expect(ledger.landedLately(SUB, 0, before)).toEqual([landed, during]);
  });

  it('is as long ago as it was when the ledger is read back, and when it is pruned', async () => {
    const [ended, first, second] = [call(1, 4), call(0), call(0, 5, OTHER)];
    for (const c of [ended, first, second]) await ledger.recordServed(c);
    for (const c of [ended, first]) await ledger.recordLanded(null, null, [c.requestDigest]);
    clock += MINUTE;
    await ledger.recordLanded(null, null, [second.requestDigest]);
    clock += 9 * MINUTE - 1;
    await ledger.prune(5);
    const ledgers = [ledger, await readBack()];
    const both = () => ledgers.map((l) => [says(l), says(l, OTHER)]);
    expect(both()).toEqual([[LATELY, LATELY], [LATELY, LATELY]]);
    clock += 1;
    expect(both()).toEqual([[LONG_AGO, LATELY], [LONG_AGO, LATELY]]);
    clock += MINUTE;
    expect(both()).toEqual([[LONG_AGO, LONG_AGO], [LONG_AGO, LONG_AGO]]);
  });

  it('still landed lately once the clock is set back, and keeps no other from having landed long ago', async () => {
    const [first, second] = [call(0), call(0, 5, OTHER)];
    for (const c of [first, second]) await ledger.recordServed(c);
    await ledger.recordLanded(null, null, [first.requestDigest]);
    clock -= 60 * MINUTE;
    await ledger.recordLanded(null, null, [second.requestDigest]);
    const ledgers = [ledger, await readBack()];
    const both = () => ledgers.map((l) => [says(l), says(l, OTHER)]);
    expect(both()).toEqual([[LATELY, LATELY], [LATELY, LATELY]]);
    clock += 10 * MINUTE;
    expect(both()).toEqual([[LATELY, LONG_AGO], [LATELY, LONG_AGO]]);
  });

  it.each([
    ['no time, as by an earlier release', () => undefined],
    ['a time that is no number', () => String(clock)],
  ])('is long ago where the journal has it with %s', async (_what, recordedAt) => {
    const { requestDigest } = call(0);
    await ledger.recordServed(call(0));
    const entry = { type: 'landed', batchId: null, tx: null, digests: [requestDigest], counted: {}, recordedAt: recordedAt() };
    await appendFile(join(dir, 'seller-ledger.jsonl'), `${JSON.stringify(entry)}\n`);
    const reread = await readBack();
    expect([reread.stateOf(requestDigest), says(reread)]).toEqual(['landed', LONG_AGO]);
  });
});
