// SPDX-License-Identifier: Apache-2.0

/**
 * Access keys (OT-RFC-27): what the node's own agents and scripts call
 * the gateway with. A key spends the buyer's subscription through the node; it
 * cannot touch a wallet, and it opens no other route of the node's API. A
 * node or agent token is not a key.
 *   - The secret is shown once, when the key is made; the node keeps only its
 *     sha256, and compares hashes in constant time.
 *   - Its id is the secret's first `KEY_ID_HEX` hex digits after the prefix,
 *     64 bits; a new key whose id another key has is made again. Keys made
 *     with 10.1.0's 8-digit ids keep them.
 *   - Each key has a label, a budget in wei, the services it may call (or all),
 *     a rate in calls per second, and an expiry.
 *   - A revocation takes effect at the next call.
 *   - A key's budget holds across its calls at once: each call reserves the
 *     most it may cost before it is sent, and is charged what it cost after.
 *     A call whose cost is not known yet (one its seller refused or never
 *     answered) keeps its reservation until the gateway knows. A key shows
 *     what its calls hold so (`reserved`) beside what they cost (`spent`).
 *   - A key may be made for one of the node's local agents, and its budget
 *     may renew with the plan: it then holds for each epoch, against what the
 *     key's calls of that epoch cost, and `spent` shows the epoch's. Both are
 *     kept apart from the ledger (key-settings.ts).
 * Kept in the buyer's ledger (buyer-ledger.ts), with the gateway's calls: the
 * keys as made and revoked, and what each call charged, in the call's own
 * record. The ledger is read once, and keeps the keys in memory.
 */
import { createHash, randomBytes } from 'node:crypto';
import { BuyerLedger } from './buyer-ledger.js';
import { KeySettings, type KeyAgent, type KeySetting } from './key-settings.js';

const PREFIX = 'dkgmk_';
/** Hex digits of a key's id after its prefix: 64 bits. 10.1.0 made ids of 8. */
export const KEY_ID_HEX = 16;
/** How many secrets a key's making draws before it gives up on an id of its own. */
const MAKE_ATTEMPTS = 8;

export interface AccessKeyScopes {
  label: string;
  /** The most the key's calls may cost together, in wei. */
  budget: bigint;
  /** Service ids it may call; `null` for every service the subscription funds. */
  services: string[] | null;
  rps: number;
  /** Chain seconds; `null` for no expiry. */
  expiresAt: number | null;
  /** The local agent integration it is for. */
  agent?: KeyAgent;
  /** Its budget holds for each epoch, starting again each epoch the plan pays for. */
  renewsWithPlan?: boolean;
}

/** A key as the node API shows it (`Key`), never with its secret. */
export interface AccessKey {
  keyId: string;
  label: string;
  budget: string;
  spent: string;
  /**
   * What its calls not yet settled hold of its budget, in wei: those in flight, and those whose cost is not known
   * yet. What it has left is budget − spent − reserved.
   */
  reserved: string;
  services: string[] | null;
  rps: number;
  expiresAt: number | null;
  revoked: boolean;
  lastUsedAt: number | null;
  /** The local agent integration it was made for; null for none. */
  agent: KeyAgent | null;
  /** Its budget holds for each epoch, and `spent` is the epoch's: what its calls of the epoch cost. */
  renewsWithPlan: boolean;
}

/** A key as the ledger holds it: what it shows but `reserved`, read each time it is shown, and what its settings add. */
export type KeptKey = Omit<AccessKey, 'reserved' | 'agent' | 'renewsWithPlan'>;

export type KeyCheck =
  | { ok: true; key: AccessKey }
  | { ok: false; status: 401 | 429; code: 'missing_key' | 'unknown_key' | 'revoked_key' | 'expired_key' | 'key_rate' };

const hashOf = (secret: string) => createHash('sha256').update(secret).digest();

export class AccessKeys {
  /** Where the keys are kept, with the gateway's calls. */
  readonly ledger: BuyerLedger;
  /** What each key is for: its agent, and whether its budget renews with the plan. */
  readonly settings: KeySettings;
  /** keyId => when its recent calls were let in, for the rate. */
  private readonly recent = new Map<string, number[]>();

  /** @param dirOrLedger the buyer's directory, whose ledger it opens, or the ledger itself */
  constructor(
    dirOrLedger: string | BuyerLedger,
    /** The secrets' randomness; node's `randomBytes` but in tests. */
    private readonly random: (size: number) => Buffer = randomBytes,
  ) {
    this.ledger = typeof dirOrLedger === 'string' ? new BuyerLedger(dirOrLedger) : dirOrLedger;
    this.settings = new KeySettings(this.ledger.dir);
    // Read at once, so a key a call presents shows what it is for: a read that fails is tried again at the next use.
    void this.settings.load().catch(() => undefined);
  }

  /**
   * Make a key. Its secret is returned this once and never kept. Its id is checked against every key's under the
   * ledger's lock (`BuyerLedger.makeKey`), so two makes at once never share one. Its agent and renewal are kept once
   * the key is made; a key whose settings cannot be kept is revoked, and the make fails.
   */
  async make(scopes: AccessKeyScopes, now: number): Promise<{ secret: string; key: AccessKey }> {
    if (!Number.isSafeInteger(scopes.rps) || scopes.rps < 1) throw new Error('rps must be a positive integer');
    const setting: KeySetting | undefined = scopes.agent || scopes.renewsWithPlan
      ? { ...(scopes.agent ? { agent: { id: scopes.agent.id, name: scopes.agent.name } } : {}), renewsWithPlan: scopes.renewsWithPlan === true }
      : undefined;
    for (let attempt = 0; attempt < MAKE_ATTEMPTS; attempt++) {
      const secret = `${PREFIX}${this.random(24).toString('hex')}`;
      const keyId = secret.slice(0, PREFIX.length + KEY_ID_HEX);
      const key = await this.ledger.makeKey({
        keyId, hash: hashOf(secret).toString('hex'), label: scopes.label, budget: scopes.budget.toString(),
        services: scopes.services, rps: scopes.rps, expiresAt: scopes.expiresAt, at: now,
      });
      if (!key) continue;
      if (setting) {
        try {
          await this.settings.set(keyId, setting);
        } catch (err) {
          await this.ledger.revokeKey(keyId, now).catch(() => undefined);
          throw err;
        }
      }
      await this.settings.load();
      return { secret, key: this.shown(key) };
    }
    throw new Error(`no key id of its own after ${MAKE_ATTEMPTS} secrets`);
  }

  /** Revoke a key: the key as it stands then, as `list` shows it without an epoch, or `null` for no such key. */
  async revoke(keyId: string, now: number): Promise<AccessKey | null> {
    const key = await this.ledger.revokeKey(keyId, now);
    await this.settings.load();
    return key ? this.shown(key) : null;
  }

  /** The keys; a key whose budget renews with the plan shows what its calls of `epoch` cost and hold, when it is given. */
  async list(epoch?: number): Promise<AccessKey[]> {
    await this.settings.load();
    return (await this.ledger.keyList()).map((k) => this.shown(k, epoch));
  }

  /** Whether a key's budget renews with the plan from now on: the key as it stands then, or `null` for no such key. */
  async setRenewal(keyId: string, renewsWithPlan: boolean, epoch?: number): Promise<AccessKey | null> {
    const key = (await this.ledger.keyList()).find((k) => k.keyId === keyId);
    if (!key) return null;
    const settings = await this.settings.load();
    await this.settings.set(keyId, { ...settings.get(keyId), renewsWithPlan });
    return this.shown(key, epoch);
  }

  /**
   * Whether `secret` is a live key of this node, within its rate: the check a
   * call meets before its body is read. The key is looked up in the ledger by
   * the secret's hash (`BuyerLedger.keyByHash`).
   */
  async check(secret: string | undefined, now: number): Promise<KeyCheck> {
    if (!secret) return { ok: false, status: 401, code: 'missing_key' };
    return this.admit(await this.ledger.keyByHash(hashOf(secret)), now);
  }

  /**
   * The checks of `check` for a key the node names itself, by its id: the calls it makes for its agents, which are
   * charged to a key whose secret nobody presents. Revoked, expired and over its rate alike, sharing its rate with
   * the calls that present its secret.
   */
  async checkById(keyId: string, now: number): Promise<KeyCheck> {
    return this.admit((await this.ledger.keyList()).find((k) => k.keyId === keyId), now);
  }

  /** A key found, or not, against its revocation, expiry and rate. */
  private admit(found: KeptKey | undefined, now: number): KeyCheck {
    if (!found) return { ok: false, status: 401, code: 'unknown_key' };
    if (found.revoked) return { ok: false, status: 401, code: 'revoked_key' };
    if (found.expiresAt !== null && now >= found.expiresAt) return { ok: false, status: 401, code: 'expired_key' };
    const ms = Date.now();
    const recent = (this.recent.get(found.keyId) ?? []).filter((t) => ms - t < 1_000);
    if (recent.length >= found.rps) return { ok: false, status: 429, code: 'key_rate' };
    this.recent.set(found.keyId, [...recent, ms]);
    return { ok: true, key: this.shown(found) };
  }

  /**
   * Reserve `value` of the key's budget for a call of `epoch` about to be sent:
   * false, reserving nothing, when what its calls cost, what is reserved and
   * `value` would pass its budget. A key whose budget renews with the plan
   * counts what its calls of `epoch` cost and what is reserved for that epoch;
   * another, what all of them did and hold.
   */
  async reserve(keyId: string, value: bigint, epoch?: number): Promise<boolean> {
    return (await this.reserveOrLack(keyId, value, epoch)) === 0n;
  }

  /** As `reserve`, answering what the key's budget lacks for the call: 0 once `value` is reserved. */
  async reserveOrLack(keyId: string, value: bigint, epoch?: number): Promise<bigint> {
    const renews = (await this.settings.load()).get(keyId)?.renewsWithPlan === true;
    return this.ledger.reserveOrLack(keyId, value, renews ? epoch : undefined);
  }

  /** Reserve `value` whatever the key has left: a call whose cost is not known yet, read back at load. */
  hold(keyId: string, value: bigint): void {
    this.ledger.hold(keyId, value);
  }

  release(keyId: string, value: bigint): void {
    this.ledger.release(keyId, value);
  }

  /** What the key's calls in flight, or whose cost is not known yet, may still cost. */
  reservedOf(keyId: string): bigint {
    return this.ledger.reservedOf(keyId);
  }

  /**
   * A key as the node API shows it, from the ledger's copy, with what its calls not yet settled hold now, and what it
   * is for, as the settings read so far say. A key whose budget renews with the plan shows what its calls of `epoch`
   * cost and what is reserved for that epoch, when it is given.
   */
  private shown(key: KeptKey, epoch?: number): AccessKey {
    const setting = this.settings.read().get(key.keyId);
    const renews = setting?.renewsWithPlan === true;
    const period = renews ? epoch : undefined;
    return {
      ...key,
      ...(period !== undefined ? { spent: this.ledger.spentIn(key.keyId, period).toString() } : {}),
      reserved: (period !== undefined ? this.ledger.reservedIn(key.keyId, period) : this.reservedOf(key.keyId)).toString(),
      agent: setting?.agent ?? null,
      renewsWithPlan: renews,
    };
  }
}
