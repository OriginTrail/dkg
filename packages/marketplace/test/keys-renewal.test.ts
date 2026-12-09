// SPDX-License-Identifier: Apache-2.0
/**
 * Access keys made for an agent, and keys whose budget renews with the plan:
 * what each is for is kept apart from the ledger's journal, read back after a
 * restart, and changed by itself; a renewing key's budget holds for each
 * epoch, against what its calls of that epoch cost and hold, while another
 * key's holds for its lifetime; a call whose accepted record is being written,
 * or could not be, counts once, at its reservation, against its own epoch
 * alone, and gives back no other call's reservation once written; and a key
 * whose settings cannot be kept is revoked.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessKeys, BUYER_LEDGER_FILE, Journal, KEY_SETTINGS_FILE, KeySettings, type KeptReceipt, type OpenReceipt } from '../src/index.js';

const SUBSCRIPTION = `0x${'0a'.repeat(32)}`;
const AGENT = { id: 'hermes', name: 'Hermes' };
const scopes = (budget: bigint, extra: object = {}) => ({ label: 'agent key', budget, services: null, rps: 1_000, expiresAt: null, ...extra });

let dir: string;
let calls = 0;

/** A call of `epoch` accepted with a receipt worth `value`, as the gateway records it. */
const accepted = (keyId: string, value: bigint, epoch: number): KeptReceipt => {
  const nonce = String(calls++);
  return {
    callId: `0x${nonce.padStart(64, '0')}`, epoch, subscriptionId: SUBSCRIPTION, budgetIndex: 0, seller: '1', keyId,
    request: { subscriptionId: SUBSCRIPTION, serviceId: SUBSCRIPTION, seller: '1', nonce, pricePerUnit: '1', maxUnits: '1000', maxValueWei: '1000', issuedAt: 1, expiry: 2 },
    signature: '0x', receipt: { requestDigest: SUBSCRIPTION, resultCommitment: SUBSCRIPTION, units: String(value), valueWei: String(value), completedAt: 2 },
    receiptSignature: '0x', state: 'held',
  };
};
/** A call of `epoch` its seller never answered, as the gateway records it: its key reserves `most` until it is known whether it landed. */
const unanswered = (keyId: string, most: bigint, epoch: number): OpenReceipt => {
  const nonce = String(calls++);
  return {
    callId: `0x${nonce.padStart(64, '0')}`, epoch, subscriptionId: SUBSCRIPTION, budgetIndex: 0, seller: '1', keyId,
    request: { subscriptionId: SUBSCRIPTION, serviceId: SUBSCRIPTION, seller: '1', nonce, pricePerUnit: '1', maxUnits: String(most), maxValueWei: String(most), issuedAt: 1, expiry: 2 },
    signature: '0x', state: 'open', problem: 'unanswered',
  };
};
/** A call of `epoch` as the gateway records it before it is sent, its key reserving `most` for it. */
const sentCall = (keyId: string, most: bigint, epoch: number): OpenReceipt => ({ ...unanswered(keyId, most, epoch), problem: 'sent' });
/** That call accepted with a receipt worth `value`. */
const acceptedAs = ({ problem: _sent, ...call }: OpenReceipt, value: bigint): KeptReceipt => ({
  ...call, state: 'held', receiptSignature: '0x',
  receipt: { requestDigest: SUBSCRIPTION, resultCommitment: SUBSCRIPTION, units: String(value), valueWei: String(value), completedAt: 2 },
});
/** Whether `value` fits what the key has left of its budget for `epoch`, reserving nothing. */
const fits = async (keys: AccessKeys, keyId: string, value: bigint, epoch: number) => {
  const fit = await keys.reserve(keyId, value, epoch);
  if (fit) keys.release(keyId, value);
  return fit;
};
const ledgerTypes = async () => (await readFile(join(dir, BUYER_LEDGER_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l).type);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-keys-renewal-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a key made for an agent, renewing with the plan', () => {
  it('shows what it is for, kept apart from the ledger and read back after a restart', async () => {
    const keys = new AccessKeys(dir);
    const { key, secret } = await keys.make(scopes(100n, { agent: AGENT, renewsWithPlan: true }), 1);
    expect(key).toMatchObject({ agent: AGENT, renewsWithPlan: true, spent: '0', reserved: '0' });
    const plain = (await keys.make(scopes(100n), 1)).key;
    expect(plain).toMatchObject({ agent: null, renewsWithPlan: false });
    expect(await keys.check(secret, 2)).toMatchObject({ ok: true, key: { agent: AGENT, renewsWithPlan: true } });
    // The ledger's journal holds keys as before; the settings are a file of their own, the node's user's alone.
    expect(await ledgerTypes()).toEqual(['key', 'key']);
    expect(JSON.parse(await readFile(join(dir, KEY_SETTINGS_FILE), 'utf8'))).toEqual({ [key.keyId]: { agent: AGENT, renewsWithPlan: true } });
    expect((await stat(join(dir, KEY_SETTINGS_FILE))).mode & 0o777).toBe(0o600);
    expect(await new AccessKeys(dir).list()).toEqual(await keys.list());
    // A key made for an agent alone does not renew.
    expect((await keys.make(scopes(5n, { agent: AGENT }), 1)).key).toMatchObject({ agent: AGENT, renewsWithPlan: false });
  });

  it("holds its budget for each epoch, against what that epoch's calls cost, where another key's holds for its lifetime", async () => {
    const keys = new AccessKeys(dir);
    const renewing = (await keys.make(scopes(100n, { renewsWithPlan: true }), 1)).key;
    const lifetime = (await keys.make(scopes(100n), 1)).key;
    for (const k of [renewing, lifetime]) {
      expect(await keys.reserve(k.keyId, 80n, 3)).toBe(true);
      await keys.ledger.recordAccepted(accepted(k.keyId, 70n, 3), 5);
      keys.release(k.keyId, 80n);
    }
    // Epoch 3: both have 30 left.
    expect(await keys.reserve(renewing.keyId, 31n, 3)).toBe(false);
    expect(await keys.reserve(lifetime.keyId, 31n, 3)).toBe(false);
    // Epoch 4: the renewing key starts again; the other has what its lifetime left.
    expect(await keys.reserve(renewing.keyId, 90n, 4)).toBe(true);
    expect(await keys.reserve(lifetime.keyId, 31n, 4)).toBe(false);
    keys.release(renewing.keyId, 90n);
    const shown = async (epoch?: number) => Object.fromEntries((await keys.list(epoch)).map((k) => [k.keyId, k.spent]));
    expect(await shown(3)).toEqual({ [renewing.keyId]: '70', [lifetime.keyId]: '70' });
    expect(await shown(4)).toEqual({ [renewing.keyId]: '0', [lifetime.keyId]: '70' });
    // Without an epoch, a key shows what all its calls cost, and its budget holds as a lifetime's.
    expect(await shown()).toEqual({ [renewing.keyId]: '70', [lifetime.keyId]: '70' });
    expect(await keys.reserve(renewing.keyId, 31n)).toBe(false);
  });

  it("leaves out of an epoch's budget what its calls of earlier epochs whose cost is not known still reserve, where a lifetime key counts it", async () => {
    const keys = new AccessKeys(dir);
    const renewing = (await keys.make(scopes(100n, { renewsWithPlan: true }), 1)).key;
    const lifetime = (await keys.make(scopes(100n), 1)).key;
    for (const k of [renewing, lifetime]) {
      // A call of epoch 3 its seller never answered reserves its most, all of the budget, until it is known whether it landed.
      expect(await keys.reserve(k.keyId, 100n, 3)).toBe(true);
      await keys.ledger.recordSent(unanswered(k.keyId, 100n, 3));
      expect(await keys.reserve(k.keyId, 1n, 3)).toBe(false);
    }
    // Epoch 4: the renewing key has all its budget for the epoch's calls; the lifetime key still counts the call.
    expect(await keys.reserve(renewing.keyId, 100n, 4)).toBe(true);
    expect(await keys.reserve(renewing.keyId, 1n, 4)).toBe(false);
    expect(await keys.reserve(lifetime.keyId, 1n, 4)).toBe(false);
    // Each shows what is reserved: for epoch 4, the renewing key its reservation of epoch 4 alone; without an epoch, all.
    const reserved = async (epoch?: number) => Object.fromEntries((await keys.list(epoch)).map((k) => [k.keyId, k.reserved]));
    expect(await reserved(4)).toEqual({ [renewing.keyId]: '100', [lifetime.keyId]: '100' });
    expect(await reserved()).toEqual({ [renewing.keyId]: '200', [lifetime.keyId]: '100' });
  });

  it('counts a call whose accepted record is being written at its reservation alone, so a call that fits is let in meanwhile', async () => {
    const keys = new AccessKeys(dir);
    const { key } = await keys.make(scopes(100n, { renewsWithPlan: true }), 1);
    // A call of epoch 3 reserves its most, 60, and is sent.
    expect(await keys.reserve(key.keyId, 60n, 3)).toBe(true);
    const { problem: _unanswered, ...call } = unanswered(key.keyId, 60n, 3);
    await keys.ledger.recordSent({ ...call, state: 'open', problem: 'sent' });
    // Its receipt, worth 50, is accepted, and the record's write waits.
    let write!: () => void;
    const writable = new Promise<void>((resolve) => { write = resolve; });
    const append = Journal.prototype.append;
    vi.spyOn(Journal.prototype, 'append').mockImplementationOnce(async function (this: Journal<unknown>, entry: unknown) {
      await writable;
      return append.call(this, entry);
    });
    const receipt = { requestDigest: SUBSCRIPTION, resultCommitment: SUBSCRIPTION, units: '50', valueWei: '50', completedAt: 2 };
    const accepting = keys.ledger.recordAccepted({ ...call, state: 'held', receipt, receiptSignature: '0x' }, 5);
    // Meanwhile a call of 40 fits: the first counts at the 60 it reserves until its record is on disk, not at 50 more.
    expect(await keys.reserve(key.keyId, 40n, 3)).toBe(true);
    write();
    await accepting;
    // On disk: the first counts at its receipt, and the second's 40 is reserved.
    expect((await keys.list(3))[0]).toMatchObject({ spent: '50', reserved: '40' });
    expect(await keys.reserve(key.keyId, 11n, 3)).toBe(false);
  });

  it('counts a call whose accepted record cannot be written once, at its reservation, against its own epoch alone, as a restart does', async () => {
    const keys = new AccessKeys(dir);
    const { key } = await keys.make(scopes(100n, { renewsWithPlan: true }), 1);
    // A call of epoch 3 reserves its most, 60, and is sent; its receipt, worth 50, is accepted, and the record cannot be written.
    expect(await keys.reserve(key.keyId, 60n, 3)).toBe(true);
    const call = sentCall(key.keyId, 60n, 3);
    await keys.ledger.recordSent(call);
    vi.spyOn(Journal.prototype, 'append').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    await expect(keys.ledger.recordAccepted(acceptedAs(call, 50n), 5)).rejects.toThrow('ENOSPC');
    for (const k of [keys, new AccessKeys(dir)]) {
      // Epoch 3 counts it at the 60 it reserves, not at 50 more: room for 40, not 41.
      expect((await k.list(3))[0]).toMatchObject({ spent: '0', reserved: '60' });
      expect(await fits(k, key.keyId, 41n, 3)).toBe(false);
      expect(await fits(k, key.keyId, 40n, 3)).toBe(true);
      // Epoch 4 has its whole budget.
      expect((await k.list(4))[0]).toMatchObject({ spent: '0', reserved: '0' });
      expect(await fits(k, key.keyId, 100n, 4)).toBe(true);
    }
  });

  it("leaves the next epoch's budget whole while an accepted record of an earlier epoch is being written", async () => {
    const keys = new AccessKeys(dir);
    const { key } = await keys.make(scopes(100n, { renewsWithPlan: true }), 1);
    expect(await keys.reserve(key.keyId, 60n, 3)).toBe(true);
    const call = sentCall(key.keyId, 60n, 3);
    await keys.ledger.recordSent(call);
    // Its receipt, worth 50, is accepted, and the record's write waits while epoch 4 starts.
    let write!: () => void;
    const writable = new Promise<void>((resolve) => { write = resolve; });
    const append = Journal.prototype.append;
    vi.spyOn(Journal.prototype, 'append').mockImplementationOnce(async function (this: Journal<unknown>, entry: unknown) {
      await writable;
      return append.call(this, entry);
    });
    const accepting = keys.ledger.recordAccepted(acceptedAs(call, 50n), 5);
    // Meanwhile epoch 4 has its whole budget, and epoch 3 counts the call at its reservation alone.
    expect((await keys.list(4))[0]).toMatchObject({ spent: '0', reserved: '0' });
    expect(await fits(keys, key.keyId, 100n, 4)).toBe(true);
    expect((await keys.list(3))[0]).toMatchObject({ spent: '0', reserved: '60' });
    write();
    await accepting;
    // On disk: epoch 3 counts its receipt, and epoch 4 is still whole.
    expect((await keys.list(3))[0]).toMatchObject({ spent: '50', reserved: '0' });
    expect((await keys.list(4))[0]).toMatchObject({ spent: '0', reserved: '0' });
    expect(await fits(keys, key.keyId, 100n, 4)).toBe(true);
  });

  it("gives back no other call's reservation when the gateway gave the call's own back while its accepted record was being written", async () => {
    const keys = new AccessKeys(dir);
    const { key } = await keys.make(scopes(100n, { renewsWithPlan: true }), 1);
    expect(await keys.reserve(key.keyId, 60n, 3)).toBe(true);
    const call = sentCall(key.keyId, 60n, 3);
    await keys.ledger.recordSent(call);
    // Its receipt, worth 50, is accepted, and the record's write waits.
    let write!: () => void;
    const writable = new Promise<void>((resolve) => { write = resolve; });
    let waiting!: () => void;
    const paused = new Promise<void>((resolve) => { waiting = resolve; });
    const append = Journal.prototype.append;
    vi.spyOn(Journal.prototype, 'append').mockImplementationOnce(async function (this: Journal<unknown>, entry: unknown) {
      waiting();
      await writable;
      return append.call(this, entry);
    });
    const accepting = keys.ledger.recordAccepted(acceptedAs(call, 50n), 5);
    await paused;
    // Meanwhile the gateway's job gives the call's 60 back, and a call of epoch 4 reserves 40.
    keys.ledger.releaseCall(call);
    expect(await keys.reserve(key.keyId, 40n, 4)).toBe(true);
    write();
    await accepting;
    // On disk, the record gives back nothing more: epoch 4 still holds its 40, with room for 60, not 61.
    expect((await keys.list(4))[0]).toMatchObject({ spent: '0', reserved: '40' });
    expect(await fits(keys, key.keyId, 61n, 4)).toBe(false);
    expect(await fits(keys, key.keyId, 60n, 4)).toBe(true);
  });

  it('changes whether it renews by itself, and finds no key it does not hold', async () => {
    const keys = new AccessKeys(dir);
    const { key } = await keys.make(scopes(100n, { agent: AGENT }), 1);
    await keys.ledger.recordAccepted(accepted(key.keyId, 60n, 7), 5);
    expect(await keys.setRenewal(key.keyId, true, 8)).toMatchObject({ agent: AGENT, renewsWithPlan: true, spent: '0' });
    expect(await keys.reserve(key.keyId, 100n, 8)).toBe(true);
    keys.release(key.keyId, 100n);
    expect(await keys.setRenewal(key.keyId, false, 8)).toMatchObject({ agent: AGENT, renewsWithPlan: false, spent: '60' });
    expect(await keys.reserve(key.keyId, 41n, 8)).toBe(false);
    expect(await keys.setRenewal('dkgmk_none', true)).toBeNull();
  });

  it('is revoked when what it is for cannot be kept, and the make fails', async () => {
    const keys = new AccessKeys(dir);
    vi.spyOn(keys.settings, 'set').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    await expect(keys.make(scopes(100n, { renewsWithPlan: true }), 1)).rejects.toThrow('ENOSPC');
    expect(await keys.list()).toEqual([expect.objectContaining({ revoked: true, renewsWithPlan: false })]);
  });
});

describe('the key settings file', () => {
  it('is read again after a read that failed, and keeps one write at a time', async () => {
    await writeFile(join(dir, KEY_SETTINGS_FILE), 'not json');
    const settings = new KeySettings(dir);
    await expect(settings.load()).rejects.toThrow();
    await writeFile(join(dir, KEY_SETTINGS_FILE), JSON.stringify({ dkgmk_a: { renewsWithPlan: true } }));
    expect([...(await settings.load())]).toEqual([['dkgmk_a', { renewsWithPlan: true }]]);
    await Promise.all([settings.set('dkgmk_b', { renewsWithPlan: false }), settings.set('dkgmk_c', { agent: AGENT, renewsWithPlan: true })]);
    expect(Object.keys(JSON.parse(await readFile(join(dir, KEY_SETTINGS_FILE), 'utf8')))).toEqual(['dkgmk_a', 'dkgmk_b', 'dkgmk_c']);
  });

  it('fails to read where it cannot be read, and so does the key list', async () => {
    await mkdir(join(dir, KEY_SETTINGS_FILE));
    await expect(new KeySettings(dir).load()).rejects.toMatchObject({ code: 'EISDIR' });
    await expect(new AccessKeys(dir).list()).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
