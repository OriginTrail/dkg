// SPDX-License-Identifier: Apache-2.0
/**
 * The buyer's ledger handed back to the journals it replaces, for a rollback
 * to a release before it (buyer-ledger.ts, `handBackBuyerLedger`): from the
 * journals of fixtures/legacy-buyer-journals, through the ledger with new
 * calls, a key made, a revocation and an epoch made final, back to journals
 * that the readers of releases before the ledger (fixtures/legacy-buyer-readers,
 * copied from them) read as the ledger held them; read again by the next start
 * with the ledger; refused, changing nothing, when those journals were
 * written after the ledger read them, or hold records a ledger with no record
 * of reading them may not hold; and run again whole after a hand-back that
 * stopped part-way.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/journal.js')>();
  return { ...actual, writeDurably: vi.fn(actual.writeDurably) };
});

import {
  BUYER_LEDGER_FILE,
  BUYER_LEDGER_KEPT_FILE,
  BuyerLedger,
  handBackBuyerLedger,
  LEGACY_BUYER_JOURNALS,
  planBuyerLedgerHandBack,
  type HeldReceipt,
  type KeptReceipt,
  type KeyRecord,
  type OpenReceipt,
  type ReconciledRow,
  type UnresolvedReceipt,
} from '../src/index.js';
import { writeDurably } from '../src/journal.js';
import { AccessKeys as LegacyAccessKeys } from './fixtures/legacy-buyer-readers/keys.js';
import { LegacyGatewayJournals } from './fixtures/legacy-buyer-readers/gateway-load.js';

const FIXTURE = join(__dirname, 'fixtures', 'legacy-buyer-journals');
/** The fixture's subscriptions of epochs 1 and 3, its service, and its two keys; epoch 4's subscription. */
const SUB1 = '0x22405635b844317d29188a0125198aae9fd2b94a2695aa61fedff952278194bd';
const SUB3 = '0x90bce2dfb937aa3522f61d7260c286bdf54514237c905ed2bbb09999be9cf38c';
const SUB4 = `0x${'44'.repeat(32)}`;
const SUB8 = `0x${'88'.repeat(32)}`;
const SERVICE = '0xccb062834bccd8703005a246dbfd1f0ef778a2e11bc0a29e0a5b6cef35feb4ca';
const MAIN = 'dkgmk_a37cad0b';
const REVOKED = 'dkgmk_03953501';
/** What each call may cost at most, and when the fixture's calls were issued. */
const MOST = 620n;
const ISSUED_AT = 1_799_432_137;
/** The fixture's call whose seller refused it (`BudgetExhausted`), and whose request landed all the same. */
const LANDED_OPEN = '0x26b85f6dfd537c009e7f9d631eb428dede5f628904ed046ef2744d9579bdfe1c';
/** A key made with the ledger. */
const NEW: KeyRecord = {
  keyId: 'dkgmk_00112233445566ff', hash: createHash('sha256').update('dkgmk_00112233445566ff-secret').digest('hex'), label: 'agent-2',
  budget: '100000', services: [SERVICE], rps: 5, expiresAt: ISSUED_AT + 86_400, at: ISSUED_AT + 150,
};

let dir: string;

/** A call of the fixture's service, before it is sent. */
function callOf(epoch: number, subscriptionId: string, nonce: number, keyId: string): Omit<HeldReceipt, 'state'> {
  return {
    callId: `0x${createHash('sha256').update(`${subscriptionId}:1:${nonce}`).digest('hex')}`, epoch, subscriptionId, budgetIndex: 0, seller: '1', keyId,
    request: {
      subscriptionId, serviceId: SERVICE, seller: '1', nonce: String(nonce), pricePerUnit: '10', maxUnits: '62', maxValueWei: String(MOST),
      issuedAt: ISSUED_AT, expiry: ISSUED_AT + 600,
    },
    signature: '0x01',
  };
}
const sent = (c: Omit<HeldReceipt, 'state'>): OpenReceipt => ({ ...c, state: 'open', problem: 'sent' });
/** A call sent as the gateway sends one: its most value reserved of its key's budget, then its first record. */
async function send(ledger: BuyerLedger, c: Omit<HeldReceipt, 'state'>): Promise<void> {
  expect(await ledger.reserve(c.keyId, MOST)).toBe(true);
  await ledger.recordSent(sent(c));
}
const unanswered = (c: Omit<HeldReceipt, 'state'>): UnresolvedReceipt => ({ ...c, state: 'open', problem: 'unanswered' });
const accepted = (c: Omit<HeldReceipt, 'state'>, value: bigint): KeptReceipt => ({
  ...c, state: 'held', receiptSignature: '0x02',
  receipt: { requestDigest: c.callId, resultCommitment: c.callId, units: String(value / 10n), valueWei: String(value), completedAt: ISSUED_AT + 1 },
});

const lines = async (file: string) => (await readFile(join(dir, file), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const finalRowsOf = async (epoch: number): Promise<ReconciledRow[]> =>
  (await lines(LEGACY_BUYER_JOURNALS.receipts)).find((e) => e.type === 'final' && e.epoch === epoch).rows;
/** Every file in the buyer's directory, with what it holds. */
const filesOf = async () => Object.fromEntries(await Promise.all((await readdir(dir)).sort().map(async (f) => [f, await readFile(join(dir, f), 'utf8')])));
/** The journals the ledger replaces as they are now: their texts, and each one's sha256. */
const journalTexts = () => Promise.all(Object.values(LEGACY_BUYER_JOURNALS).map((f) => readFile(join(dir, f), 'utf8')));
const journalShas = async () => Object.fromEntries(await Promise.all(Object.values(LEGACY_BUYER_JOURNALS)
  .map(async (f) => [f, createHash('sha256').update(await readFile(join(dir, f))).digest('hex')])));
/** A hand-back of the ledger in `dir`, refused for the journals named: changed since it read them, or with no record of them. */
const refusal = (reason: 'changed' | 'unrecorded', ...journals: string[]) => ({
  outcome: 'refused', reason, ledger: join(dir, BUYER_LEDGER_FILE), journals: journals.map((f) => join(dir, f)),
});
const JOURNALS = Object.values(LEGACY_BUYER_JOURNALS);

/** The ledger's journal as a build before the record of the journals it read wrote it: without those records. */
async function withoutRecord(): Promise<void> {
  const kept = (await lines(BUYER_LEDGER_FILE)).filter((e) => e.type !== 'journals');
  await writeFile(join(dir, BUYER_LEDGER_FILE), kept.map((e) => `${JSON.stringify(e)}\n`).join(''));
}

/** A hand-back whose journal write number `failing` fails, as a full disk fails it. */
async function failingHandBack(failing: number): Promise<void> {
  const { writeDurably: write } = await vi.importActual<typeof import('../src/journal.js')>('../src/journal.js');
  let writes = 0;
  vi.mocked(writeDurably).mockImplementation(async (file, text) => {
    if (++writes === failing) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return write(file, text);
  });
  try {
    await expect(handBackBuyerLedger(dir)).rejects.toThrow('ENOSPC');
  } finally {
    vi.mocked(writeDurably).mockImplementation(write);
  }
}

/** A release without the ledger, run on the fixture's journals after the ledger read them: a charge, a key, a nonce, a call, and epoch 3 made final. */
async function laterWrites(): Promise<void> {
  const later = callOf(3, SUB3, 5, MAIN);
  await appendFile(join(dir, LEGACY_BUYER_JOURNALS.keys), [
    { type: 'use', keyId: MAIN, value: '30', at: ISSUED_AT + 400 },
    { type: 'make', ...NEW },
  ].map((e) => `${JSON.stringify(e)}\n`).join(''));
  await appendFile(join(dir, LEGACY_BUYER_JOURNALS.nonces), `${JSON.stringify({ epoch: 3, subscriptionId: SUB3, seller: '1', nonce: '5' })}\n`);
  await appendFile(join(dir, LEGACY_BUYER_JOURNALS.receipts), [sent(later), { type: 'final', epoch: 3, rows: [] }]
    .map((e) => `${JSON.stringify(e)}\n`).join(''));
}

/**
 * The fixture's journals, read into the ledger, and then: epoch 3 goes on with one more call, accepted; a key is
 * made, whose calls in epoch 4 are one accepted and one its seller never answered; the fixture's live key is revoked;
 * epoch 3 is made final, its refused call that landed charged its most value.
 */
async function ledgerWithCalls(): Promise<BuyerLedger> {
  const ledger = new BuyerLedger(dir);
  await ledger.load();
  const rows3 = (await finalRowsOf(1)).map((row) => ({ ...row, subscriptionId: SUB3 }));
  const more = callOf(3, SUB3, Number(await ledger.takeNonce(3, SUB3, 1n)), MAIN);
  await send(ledger, more);
  await ledger.recordAccepted(accepted(more, 90n), ISSUED_AT + 100);
  await ledger.makeKey(NEW);
  const served = callOf(4, SUB4, Number(await ledger.takeNonce(4, SUB4, 1n)), NEW.keyId);
  await send(ledger, served);
  await ledger.recordAccepted(accepted(served, 50n), ISSUED_AT + 200);
  const lost = callOf(4, SUB4, Number(await ledger.takeNonce(4, SUB4, 1n)), NEW.keyId);
  await send(ledger, lost);
  await ledger.recordUnresolved(unanswered(lost));
  await ledger.revokeKey(MAIN, ISSUED_AT + 300);
  // As the gateway charges a call whose cost was not known and whose request landed: its most value, when issued.
  const landed = ledger.callsOf(3).find((r) => r.callId === LANDED_OPEN)!;
  await ledger.finalize(3, SUB3, rows3, [{ keyId: landed.keyId, value: BigInt(landed.request.maxValueWei), at: landed.request.issuedAt }]);
  return ledger;
}

/** A node that started buying with the ledger, with no journals before it: a key made, and a call of epoch 4 accepted at 70 wei. */
async function startedOnLedger(): Promise<BuyerLedger> {
  await rm(dir, { recursive: true, force: true });
  const ledger = new BuyerLedger(dir);
  await ledger.makeKey(NEW);
  const call = callOf(4, SUB4, Number(await ledger.takeNonce(4, SUB4, 1n)), NEW.keyId);
  await send(ledger, call);
  await ledger.recordAccepted(accepted(call, 70n), ISSUED_AT + 200);
  return ledger;
}

/** What a ledger holds of the keys, the calls of epoch 4 and the epochs made final. */
async function stateOf(ledger: BuyerLedger) {
  return {
    keys: (await ledger.keyList()).map((k) => ({ ...k, reserved: ledger.reservedOf(k.keyId).toString() })),
    calls: ledger.callsOf(4),
    held: ledger.heldValue(`${SUB4}:0`),
    finals: [ledger.final(1), ledger.final(3)],
  };
}

/** A node of a release before the ledger, started on the journals in `dir`: its keys, and its gateway's reading of its journals. */
async function legacyNode() {
  const keys = new LegacyAccessKeys(dir);
  const gateway = new LegacyGatewayJournals(dir, keys);
  await gateway.load();
  return { keys, gateway };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-ledger-hand-back-'));
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('the buyer ledger handed back to the journals it replaces', () => {
  it('is read by the readers of releases before it as the ledger held it: keys, totals, nonce counters and held calls', async () => {
    const ledger = await ledgerWithCalls();
    const before = await stateOf(ledger);
    const ledgerJournal = await readFile(join(dir, BUYER_LEDGER_FILE), 'utf8');
    // What the scenario left: the fixture's key revoked, charged the accepted call (90) and the landed one (620).
    expect(before.keys.map(({ keyId, spent, reserved, revoked }) => ({ keyId, spent, reserved, revoked }))).toEqual([
      { keyId: MAIN, spent: String(860n + 90n + MOST), reserved: '0', revoked: true },
      { keyId: REVOKED, spent: '7', reserved: '0', revoked: true },
      { keyId: NEW.keyId, spent: '50', reserved: String(MOST), revoked: false },
    ]);

    expect(await handBackBuyerLedger(dir)).toEqual({
      outcome: 'handed-back', ledger: join(dir, BUYER_LEDGER_FILE), keptAt: join(dir, BUYER_LEDGER_KEPT_FILE),
      journals: [LEGACY_BUYER_JOURNALS.keys, LEGACY_BUYER_JOURNALS.nonces, LEGACY_BUYER_JOURNALS.receipts].map((f) => join(dir, f)),
      keys: 3, nonceCounters: 1, calls: 2, finals: 2,
    });

    const { keys, gateway } = await legacyNode();
    expect(await keys.list()).toEqual(before.keys);
    expect(gateway.book.callsOf(4)).toEqual(before.calls);
    expect(gateway.heldValue(SUB4, 0)).toBe(before.held);
    expect(gateway.heldValue(SUB4, 0)).toBe(50n + MOST);
    expect([gateway.finals.get(1), gateway.finals.get(3)]).toEqual(before.finals);
    expect(gateway.book.callsOf(3)).toEqual([]);
    expect(gateway.heldValue(SUB3, 0)).toBe(0n);
    expect(gateway.heldValue(SUB1, 0)).toBe(0n);
    // Epoch 4's counter took nonces 0 and 1, so that release's next call takes 2; epoch 3's left with its epoch.
    expect(gateway.nonces).toEqual(new Map([[`${SUB4}:1`, 1n]]));
    expect(gateway.epochs).toEqual(new Set([4]));
    expect(gateway.failed).toEqual([]);

    // In those releases' own shapes: keys as made and revoked, calls without the ledger's charges.
    expect((await lines(LEGACY_BUYER_JOURNALS.keys)).map((e) => `${e.type} ${e.keyId}`)).toEqual([
      `make ${MAIN}`, `revoke ${MAIN}`, `make ${REVOKED}`, `revoke ${REVOKED}`, `make ${NEW.keyId}`,
    ]);
    expect(await lines(LEGACY_BUYER_JOURNALS.nonces)).toEqual([{ epoch: 4, subscriptionId: SUB4, seller: '1', nonce: '1' }]);
    const receipts = await lines(LEGACY_BUYER_JOURNALS.receipts);
    expect(receipts.map((e) => e.type ?? e.state)).toEqual(['final', 'final', 'held', 'open']);
    expect(receipts.filter((e) => 'charge' in e)).toEqual([]);
    // The ledger's journal is kept as it was, under a name nothing reads, the journals the hand-back wrote recorded last.
    const kept = await readFile(join(dir, BUYER_LEDGER_KEPT_FILE), 'utf8');
    expect(kept.startsWith(ledgerJournal)).toBe(true);
    expect(JSON.parse(kept.slice(ledgerJournal.length))).toEqual({ type: 'journals', as: 'handing-back', files: await journalShas() });
    await expect(readFile(join(dir, BUYER_LEDGER_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is read again by the next start with the ledger, with nothing charged twice', async () => {
    const before = await stateOf(await ledgerWithCalls());
    await handBackBuyerLedger(dir);
    const journals = await Promise.all(Object.values(LEGACY_BUYER_JOURNALS).map((f) => readFile(join(dir, f), 'utf8')));

    const again = new BuyerLedger(dir);
    expect(await stateOf(again)).toEqual(before);
    expect(await again.takeNonce(4, SUB4, 1n)).toBe(2n);
    expect(await Promise.all(Object.values(LEGACY_BUYER_JOURNALS).map((f) => readFile(join(dir, f), 'utf8')))).toEqual(journals);
    // Epoch 4 made final from there charges the call its seller never answered once, and nothing again for the rest.
    await again.finalize(4, SUB4, [], [{ keyId: NEW.keyId, value: MOST, at: ISSUED_AT }]);
    expect((await new BuyerLedger(dir).keyList()).find((k) => k.keyId === NEW.keyId)).toMatchObject({ spent: String(50n + MOST) });
  });

  it('runs again whole after one that stopped before the ledger moved, writing the same journals', async () => {
    await ledgerWithCalls();
    await handBackBuyerLedger(dir);
    const first = await journalTexts();
    // The rename never happened: the ledger is still what a release with it reads.
    await rename(join(dir, BUYER_LEDGER_KEPT_FILE), join(dir, BUYER_LEDGER_FILE));

    expect(await planBuyerLedgerHandBack(dir)).toMatchObject({ outcome: 'ready', keys: 3, nonceCounters: 1, calls: 2, finals: 2 });
    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back' });
    expect(await journalTexts()).toEqual(first);
  });

  it('is planned from its state without building the journals\' texts, and handed back as planned', async () => {
    await ledgerWithCalls();
    // Planning reads and checks the ledger as the hand-back does; only the hand-back writes the journals out.
    const stringify = vi.spyOn(JSON, 'stringify');
    const plan = await planBuyerLedgerHandBack(dir);
    const built = stringify.mock.calls.length;
    stringify.mockRestore();

    expect(built).toBe(0);
    expect(plan).toMatchObject({ outcome: 'ready', keys: 3, nonceCounters: 1, calls: 2, finals: 2 });
    expect(await handBackBuyerLedger(dir)).toEqual({ ...plan, outcome: 'handed-back' });
  });

  it.each([2, 3])('leaves the ledger as what the node reads when writing journal %i of 3 fails, and runs again whole', async (failing) => {
    const before = await stateOf(await ledgerWithCalls());
    await failingHandBack(failing);
    // The journals before the one that failed hold the ledger's state; the rest are as the ledger imported them.
    const fixture = await Promise.all(Object.values(LEGACY_BUYER_JOURNALS).map((f) => readFile(join(FIXTURE, f), 'utf8')));
    expect((await journalTexts()).map((text, i) => text !== fixture[i])).toEqual([0, 1, 2].map((i) => i < failing - 1));

    // A node started again reads the ledger: what each key spent and holds, the calls, the next nonce.
    const restarted = new BuyerLedger(dir);
    expect(await stateOf(restarted)).toEqual(before);
    expect(await restarted.takeNonce(4, SUB4, 1n)).toBe(2n);
    // Run again, it knows the journals it wrote, and those releases read the ledger's state, charged once.
    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back' });
    const { keys, gateway } = await legacyNode();
    expect(await keys.list()).toEqual(before.keys);
    expect(gateway.book.callsOf(4)).toEqual(before.calls);
    expect(gateway.nonces).toEqual(new Map([[`${SUB4}:1`, 2n]]));
  });

  it('writes the journals for a node that started buying with the ledger', async () => {
    const before = await stateOf(await startedOnLedger());

    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back', keys: 1, nonceCounters: 1, calls: 1, finals: 0 });

    const { keys, gateway } = await legacyNode();
    expect(await keys.list()).toEqual(before.keys);
    expect(gateway.book.callsOf(4)).toEqual(before.calls);
    expect(gateway.nonces).toEqual(new Map([[`${SUB4}:1`, 0n]]));
  });

  it('is nothing to do without a ledger: the journals stay as they are', async () => {
    const files = await filesOf();

    expect(await planBuyerLedgerHandBack(dir)).toEqual({ outcome: 'absent' });
    expect(await handBackBuyerLedger(dir)).toEqual({ outcome: 'absent' });
    expect(await filesOf()).toEqual(files);
  });

  it('is refused, changing nothing, when a release without the ledger wrote the journals after the ledger read them', async () => {
    await new BuyerLedger(dir).load();
    await laterWrites();
    const files = await filesOf();
    const refused = refusal('changed', ...JOURNALS);

    expect(await planBuyerLedgerHandBack(dir)).toEqual(refused);
    expect(await handBackBuyerLedger(dir)).toEqual(refused);
    expect(await filesOf()).toEqual(files);
  });

  it.each([
    { has: 'a record of the journals as it read them', unrecorded: false, refused: () => refusal('changed', LEGACY_BUYER_JOURNALS.keys, LEGACY_BUYER_JOURNALS.receipts) },
    { has: 'no record of them', unrecorded: true, refused: () => refusal('unrecorded', ...JOURNALS) },
  ])('is refused for a call such a release wrote in an epoch the ledger then made final, whatever the ledger spent: a ledger with $has', async ({ unrecorded, refused }) => {
    const ledger = new BuyerLedger(dir);
    await ledger.load();
    // The ledger's own call of epoch 8: 100 wei.
    const own = callOf(8, SUB8, Number(await ledger.takeNonce(8, SUB8, 1n)), MAIN);
    await send(ledger, own);
    await ledger.recordAccepted(accepted(own, 100n), ISSUED_AT + 500);
    // A release without the ledger, run on the journals meanwhile: a call of its own in epoch 8, 40 wei, charged.
    const theirs = callOf(8, SUB8, 7, MAIN);
    await appendFile(join(dir, LEGACY_BUYER_JOURNALS.keys), `${JSON.stringify({ type: 'use', keyId: MAIN, value: '40', at: ISSUED_AT + 600 })}\n`);
    await appendFile(join(dir, LEGACY_BUYER_JOURNALS.receipts), `${JSON.stringify(accepted(theirs, 40n))}\n`);
    // The ledger, which never read them, makes epoch 8 final.
    await ledger.finalize(8, SUB8, [], []);
    if (unrecorded) await withoutRecord();
    const files = await filesOf();

    expect(await planBuyerLedgerHandBack(dir)).toEqual(refused());
    expect(await handBackBuyerLedger(dir)).toEqual(refused());
    expect(await filesOf()).toEqual(files);
  });

  it('takes journals that are gone as nothing to lose', async () => {
    const before = await stateOf(await ledgerWithCalls());
    await rm(join(dir, LEGACY_BUYER_JOURNALS.nonces));

    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back' });
    expect(await (await legacyNode()).keys.list()).toEqual(before.keys);
  });
});

describe('a ledger with no record of the journals it read: made by a build before that record, or with none to read', () => {
  it('is refused, changing nothing, while the journals hold records, even as it read them', async () => {
    await ledgerWithCalls();
    await withoutRecord();
    const files = await filesOf();
    const refused = refusal('unrecorded', ...JOURNALS);

    expect(await planBuyerLedgerHandBack(dir)).toEqual(refused);
    expect(await handBackBuyerLedger(dir)).toEqual(refused);
    expect(await filesOf()).toEqual(files);
  });

  it('is handed back once the journals it names are moved aside, as the refusal says', async () => {
    const before = await stateOf(await ledgerWithCalls());
    await withoutRecord();
    for (const name of JOURNALS) await rename(join(dir, name), join(dir, `${name}.moved`));

    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back', keys: 3, nonceCounters: 1, calls: 2, finals: 2 });
    const { keys, gateway } = await legacyNode();
    expect(await keys.list()).toEqual(before.keys);
    expect(gateway.book.callsOf(4)).toEqual(before.calls);
  });

  it('takes journals that hold no records as nothing to lose', async () => {
    const before = await stateOf(await startedOnLedger());
    // An empty journal, and one whose only line charges a key it never made: nothing a release before the ledger reads.
    await writeFile(join(dir, LEGACY_BUYER_JOURNALS.nonces), '');
    await writeFile(join(dir, LEGACY_BUYER_JOURNALS.keys), `${JSON.stringify({ type: 'use', keyId: MAIN, value: '30', at: ISSUED_AT })}\n`);

    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back', keys: 1, nonceCounters: 1, calls: 1 });
    expect(await (await legacyNode()).keys.list()).toEqual(before.keys);
  });

  it.each([2, 3])('runs again whole after a hand-back that failed writing journal %i of 3, knowing the journals it wrote', async (failing) => {
    const before = await stateOf(await startedOnLedger());
    await failingHandBack(failing);
    expect(JOURNALS.map((f) => existsSync(join(dir, f)))).toEqual([0, 1, 2].map((i) => i < failing - 1));

    expect(await planBuyerLedgerHandBack(dir)).toMatchObject({ outcome: 'ready' });
    expect(await handBackBuyerLedger(dir)).toMatchObject({ outcome: 'handed-back', keys: 1, nonceCounters: 1, calls: 1 });
    const { keys, gateway } = await legacyNode();
    expect(await keys.list()).toEqual(before.keys);
    expect(gateway.book.callsOf(4)).toEqual(before.calls);
    expect(gateway.nonces).toEqual(new Map([[`${SUB4}:1`, 0n]]));
  });
});
