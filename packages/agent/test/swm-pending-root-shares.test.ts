// SPDX-License-Identifier: Apache-2.0

/**
 * Root writes into a private graph that a peer declined for now, kept and
 * offered to it again after the share's tracking ended
 * (`swm/pending-root-shares.ts`). The agent's wiring is in
 * `swm-pending-root-share-wiring.test.ts`.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  encodeGossipEnvelope,
} from '@origintrail-official/dkg-core';
import type { OwedShareSendOutcome } from '../src/swm/owed-public-shares.js';
import {
  PENDING_ROOT_SHARE_RESIGN_AFTER_MS,
  PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX,
  PENDING_ROOT_SHARE_RETRY_MS,
  PENDING_ROOT_SHARE_TTL_MS,
  PENDING_ROOT_SHARES_MAX,
  PENDING_ROOT_SHARES_PER_PASS,
  PendingRootShares,
  peekPendingRootShares,
  pendingRootSharesOf,
  type PendingRootShare,
  type PendingRootShareInput,
  type PendingRootSharePorts,
} from '../src/swm/pending-root-shares.js';

const GRAPH = '0x1111111111111111111111111111111111111111/pending-root';
const CURATOR = '12D3KooWCuratorOfTheGraph';
const MEMBER = '12D3KooWAnotherMember';

interface Sent {
  readonly peerId: string;
  readonly shareOperationId: string;
  readonly wire: string;
  readonly attempt: number;
}

/** An envelope signed at `signedAtMs`, as the agent's signer makes it. */
function envelopeAt(signedAtMs: number, tag: string): Uint8Array {
  return encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION,
    type: GOSSIP_TYPE_WORKSPACE_PUBLISH,
    contextGraphId: GRAPH,
    agentAddress: '0x2222222222222222222222222222222222222222',
    timestamp: new Date(signedAtMs).toISOString(),
    signature: new Uint8Array(65),
    payload: new TextEncoder().encode(tag),
  });
}

/** A full garbage collection, as `--expose-gc` offers it: what is collected then, nothing holds. */
function garbageCollector(): () => void {
  setFlagsFromString('--expose-gc');
  return runInNewContext('gc') as () => void;
}

/** A kept share's payloads, held weakly: whether anything else still holds them. */
interface HeldWeakly {
  readonly shareOperationId: string;
  readonly message: WeakRef<Uint8Array>;
  readonly wire: WeakRef<Uint8Array>;
}

/** Keep `count` shares of 8 KiB of new payloads each, which only the store holds. */
function keepNew(store: PendingRootShares<string>, prefix: string, count: number, signedAt: number): HeldWeakly[] {
  const kept: HeldWeakly[] = [];
  for (let index = 0; index < count; index += 1) {
    const shareOperationId = `${prefix}-${index}`;
    const message = new Uint8Array(4096).fill(index % 251);
    const wire = new Uint8Array(4096).fill((index + 1) % 251);
    kept.push({ shareOperationId, message: new WeakRef(message), wire: new WeakRef(wire) });
    store.keep({ shareOperationId, contextGraphId: GRAPH, message, wire, signedAt, signer: 'signer', peers: [CURATOR] });
  }
  return kept;
}

/** The shares whose payloads something still holds, after a full collection. */
async function stillHeld(collect: () => void, shares: readonly HeldWeakly[]): Promise<string[]> {
  // A weak reference made or read in this job holds its target until the job ends.
  await new Promise((resolve) => { setImmediate(resolve); });
  collect();
  return shares.filter((share) => share.message.deref() !== undefined || share.wire.deref() !== undefined)
    .map((share) => share.shareOperationId);
}

/** A store with fake ports, a clock the test moves, and a timer the test fires. */
function harness(options: {
  answer?: (peerId: string, share: PendingRootShare<string>) => OwedShareSendOutcome | Promise<OwedShareSendOutcome>;
  resign?: (share: PendingRootShare<string>) => Promise<Uint8Array>;
  open?: () => boolean;
  maxBytes?: number;
} = {}) {
  const clock = { now: 1_000_000 };
  const sent: Sent[] = [];
  const resigned: string[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  let pending: (() => void) | null = null;
  const scheduledAfter: number[] = [];
  const ports: PendingRootSharePorts<string> = {
    resign: async (share) => {
      resigned.push(share.shareOperationId);
      return (options.resign ?? (async () => envelopeAt(clock.now, `resigned-${share.shareOperationId}`)))(share);
    },
    send: async (peerId, share) => {
      sent.push({ peerId, shareOperationId: share.shareOperationId, wire: new TextDecoder().decode(share.wire), attempt: share.attempts });
      return (options.answer ?? (() => 'delivered'))(peerId, share);
    },
    isOpen: options.open ?? (() => true),
    logInfo: (message) => infos.push(message),
    logWarn: (message) => warnings.push(message),
  };
  const store = new PendingRootShares(ports, {
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    now: () => clock.now,
    schedule: (run, ms) => {
      scheduledAfter.push(ms);
      pending = run;
      return { cancel: () => { pending = null; } };
    },
  });
  const keep = (shareOperationId: string, input: Partial<PendingRootShareInput<string>> = {}): void => {
    store.keep({
      shareOperationId,
      contextGraphId: GRAPH,
      message: new TextEncoder().encode(`message-${shareOperationId}`),
      wire: new TextEncoder().encode(`wire-${shareOperationId}`),
      signedAt: clock.now,
      signer: 'signer',
      peers: [CURATOR],
      ...input,
    });
  };
  return {
    store,
    clock,
    sent,
    resigned,
    warnings,
    infos,
    keep,
    scheduledAfter,
    /** Run the pass the timer would run, as the timer would. */
    fire: async () => {
      const run = pending;
      expect(run, 'a pass is scheduled').not.toBeNull();
      pending = null;
      run!();
      await store.whenIdle();
    },
    isScheduled: () => pending !== null,
  };
}

describe('a root share declined for now', () => {
  it('is offered again until the peer takes it, and is then forgotten', async () => {
    let settled = false;
    const h = harness({ answer: () => (settled ? 'delivered' : 'retryable') });
    h.keep('op-1');
    expect(h.store.size).toBe(1);
    expect(h.infos.join('\n')).toContain('declined for now by 1 peer');
    for (let pass = 1; pass <= 3; pass += 1) {
      h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
      await h.fire();
    }
    expect(h.sent.map((sent) => [sent.peerId, sent.attempt])).toEqual([[CURATOR, 1], [CURATOR, 2], [CURATOR, 3]]);
    expect(h.store.size).toBe(1);

    // The peer's authority settled with the root scope on its member lane.
    settled = true;
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.sent).toHaveLength(4);
    expect(h.store.size).toBe(0);
    expect(h.infos.join('\n')).toContain(`reached peer ${CURATOR.slice(-8)} on attempt 4`);
    expect(h.isScheduled()).toBe(false);
    expect(h.scheduledAfter.every((ms) => ms === PENDING_ROOT_SHARE_RETRY_MS)).toBe(true);
  });

  it('stops for a peer that declines it for good, and keeps trying one that cannot be reached', async () => {
    const answers = new Map<string, OwedShareSendOutcome[]>([
      [CURATOR, ['failed', 'failed', 'delivered']],
      [MEMBER, ['rejected']],
    ]);
    const h = harness({ answer: (peerId) => answers.get(peerId)!.shift()! });
    h.keep('op-2', { peers: [CURATOR, MEMBER] });
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.sent.map((sent) => sent.peerId).sort()).toEqual([CURATOR, MEMBER].sort());
    expect(h.store.snapshot()[0]?.peers).toEqual([CURATOR]);
    expect(h.infos.join('\n')).toContain(`declined for good by peer ${MEMBER.slice(-8)}`);

    // A node that restarts cannot be reached for a while; it is asked again.
    for (let pass = 0; pass < 2; pass += 1) {
      h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
      await h.fire();
    }
    expect(h.sent.filter((sent) => sent.peerId === CURATOR)).toHaveLength(3);
    expect(h.sent.filter((sent) => sent.peerId === MEMBER)).toHaveLength(1);
    expect(h.store.size).toBe(0);
  });

  it('is signed again once its envelope grows old, so that receivers do not refuse it as too old', async () => {
    const h = harness({ answer: () => 'retryable' });
    h.keep('op-3', { wire: envelopeAt(h.clock.now, 'original'), signedAt: h.clock.now });
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.resigned).toEqual([]);
    expect(h.sent[0]?.wire).toContain('original');

    h.clock.now += PENDING_ROOT_SHARE_RESIGN_AFTER_MS;
    await h.fire();
    expect(h.resigned).toEqual(['op-3']);
    expect(h.sent[1]?.wire).toContain('resigned-op-3');

    // The fresh envelope is used until it grows old in turn.
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.resigned).toEqual(['op-3']);
  });

  it('is given up after failed signings, and after its time, with a warning', async () => {
    const h = harness({
      answer: () => 'retryable',
      resign: async () => { throw new Error('signer unavailable'); },
    });
    h.keep('op-4', { signedAt: h.clock.now - PENDING_ROOT_SHARE_RESIGN_AFTER_MS });
    for (let pass = 1; pass <= PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX; pass += 1) {
      h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
      await h.fire();
    }
    expect(h.sent).toEqual([]);
    expect(h.store.size).toBe(0);
    expect(h.warnings.join('\n')).toContain(`not signed again after ${PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX} tries`);

    const timed = harness({ answer: () => 'retryable' });
    timed.keep('op-5');
    timed.clock.now += PENDING_ROOT_SHARE_TTL_MS - 1;
    await timed.fire();
    expect(timed.store.size).toBe(1);
    timed.clock.now += 1;
    await timed.fire();
    expect(timed.store.size).toBe(0);
    expect(timed.warnings.join('\n')).toContain(`given up after ${PENDING_ROOT_SHARE_TTL_MS / 60_000} min`);
  });

  it('is kept within bounds: peers merge, the oldest makes room, and a pass offers a bounded number', async () => {
    const h = harness({ answer: () => 'retryable' });
    h.keep('op-merge', { peers: [CURATOR] });
    h.keep('op-merge', { peers: [MEMBER, CURATOR] });
    expect([...(h.store.snapshot()[0]?.peers ?? [])].sort()).toEqual([CURATOR, MEMBER].sort());
    h.keep('op-none', { peers: [] });
    expect(h.store.size).toBe(1);

    for (let index = 0; index < PENDING_ROOT_SHARES_MAX; index += 1) h.keep(`op-room-${index}`);
    expect(h.store.size).toBe(PENDING_ROOT_SHARES_MAX);
    expect(h.store.snapshot().some((share) => share.shareOperationId === 'op-merge')).toBe(false);

    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(new Set(h.sent.map((sent) => sent.shareOperationId)).size).toBe(PENDING_ROOT_SHARES_PER_PASS);
    expect(h.warnings.join('\n')).toContain('dropped to make room for newer ones');

    const small = harness({ maxBytes: 16 });
    small.keep('op-big');
    expect(small.store.size).toBe(0);
    expect(small.warnings.join('\n')).toContain('not kept to be offered again');
  });

  it('lets go of a share that made room at once, and still warns of it', async () => {
    const collect = garbageCollector();
    let sending: Promise<OwedShareSendOutcome> | undefined;
    // Room for two shares of 8 KiB.
    const h = harness({ maxBytes: 16 * 1024, answer: () => sending ?? 'retryable' });

    // Many shares before a pass: the store holds the two newest only.
    const burst = keepNew(h.store, 'op-burst', 1_000, h.clock.now);
    expect(h.store.size).toBe(2);
    expect(await stillHeld(collect, burst)).toEqual(['op-burst-998', 'op-burst-999']);
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(new RegExp('^998 SWM root shares declined for now dropped to make room for newer ones: '
      + '.*op=op-burst-0 .*op=op-burst-1 .*op=op-burst-2 .*; and 995 more$'));

    // While a pass waits on a send, a share that makes room is let go as well:
    // only the share being sent is held, until its send ends.
    let sent!: (outcome: OwedShareSendOutcome) => void;
    sending = new Promise((resolve) => { sent = resolve; });
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    const pass = h.store.tick();
    expect(h.sent.at(-1)).toMatchObject({ shareOperationId: 'op-burst-998', attempt: 2 });
    const during = keepNew(h.store, 'op-during', 100, h.clock.now);
    expect(await stillHeld(collect, [...burst.slice(-2), ...during])).toEqual(['op-burst-998', 'op-during-98', 'op-during-99']);
    sent('retryable');
    await pass;
    expect(h.store.snapshot().map((share) => share.shareOperationId)).toEqual(['op-during-98', 'op-during-99']);
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.warnings.at(-1)).toMatch(new RegExp('^100 SWM root shares declined for now dropped to make room for newer ones: '
      + '.*op=op-burst-998 .*op=op-burst-999 .*op=op-during-0 .*; and 97 more$'));
  });

  it('leaves a share kept again for its operation to its own sends, whatever an older send of it answers', async () => {
    // Room for one share. A pass sends op-a to CURATOR and waits on the answer;
    // meanwhile op-b makes room, and op-a is kept again, for MEMBER, whose
    // answer came later. The older send's end is not the new record's.
    for (const olderAnswer of ['delivered', 'rejected'] as const) {
      let answerCurator!: (outcome: OwedShareSendOutcome) => void;
      const h = harness({
        maxBytes: 30,
        answer: (peerId) => (peerId === CURATOR
          ? new Promise<OwedShareSendOutcome>((resolve) => { answerCurator = resolve; })
          : 'retryable'),
      });
      h.keep('op-a');
      const pass = h.store.tick();
      expect(h.sent).toEqual([expect.objectContaining({ peerId: CURATOR, shareOperationId: 'op-a', attempt: 1 })]);
      h.keep('op-b');
      h.keep('op-a', { peers: [MEMBER] });
      answerCurator(olderAnswer);
      await pass;
      expect(h.store.snapshot()).toMatchObject([{ shareOperationId: 'op-a', peers: [MEMBER] }]);
      await h.fire();
      expect(h.sent.at(-1)).toEqual(expect.objectContaining({ peerId: MEMBER, shareOperationId: 'op-a', attempt: 1 }));
    }

    // The same while the older record waits on a signing that fails for the last time.
    let failSigning!: (error: Error) => void;
    let signings = 0;
    const signing = harness({
      maxBytes: 30,
      answer: () => 'retryable',
      resign: () => {
        signings += 1;
        return signings < PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX
          ? Promise.reject(new Error('signer unavailable'))
          : new Promise<Uint8Array>((_resolve, reject) => { failSigning = reject; });
      },
    });
    signing.keep('op-a', { signedAt: signing.clock.now - PENDING_ROOT_SHARE_RESIGN_AFTER_MS });
    for (let failed = 1; failed < PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX; failed += 1) {
      signing.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
      await signing.fire();
    }
    const lastSigning = signing.store.tick();
    expect(signing.resigned).toHaveLength(PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX);
    signing.keep('op-b');
    signing.keep('op-a', { peers: [MEMBER] });
    failSigning(new Error('signer unavailable'));
    await lastSigning;
    expect(signing.store.snapshot()).toMatchObject([{ shareOperationId: 'op-a', peers: [MEMBER] }]);
    expect(signing.warnings.join('\n')).not.toContain('not signed again after');
    await signing.fire();
    expect(signing.sent).toEqual([expect.objectContaining({ peerId: MEMBER, shareOperationId: 'op-a', attempt: 1 })]);
  });

  it('keeps a peer added while a send of the share waits, and a share kept after a close that a send outlasted', async () => {
    let answerCurator!: (outcome: OwedShareSendOutcome) => void;
    const h = harness({
      answer: (peerId) => (peerId === CURATOR
        ? new Promise<OwedShareSendOutcome>((resolve) => { answerCurator = resolve; })
        : 'retryable'),
    });
    // Kept again for another peer while its send waits: the same record waits for that peer once the send ends.
    h.keep('op-a');
    let pass = h.store.tick();
    h.keep('op-a', { peers: [MEMBER] });
    answerCurator('delivered');
    await pass;
    expect(h.store.snapshot()).toMatchObject([{ shareOperationId: 'op-a', peers: [MEMBER] }]);
    await h.fire();
    expect(h.sent.at(-1)).toEqual(expect.objectContaining({ peerId: MEMBER, shareOperationId: 'op-a', attempt: 2 }));

    // Closed and reopened while a send waits: the older pass changes nothing once its send ends.
    h.keep('op-c');
    pass = h.store.tick();
    expect(h.sent.at(-1)).toEqual(expect.objectContaining({ peerId: CURATOR, shareOperationId: 'op-c' }));
    h.store.close();
    h.store.reopen();
    h.keep('op-c', { peers: [MEMBER] });
    answerCurator('delivered');
    await pass;
    expect(h.store.snapshot()).toMatchObject([{ shareOperationId: 'op-c', peers: [MEMBER], attempts: 0 }]);
    await h.fire();
    expect(h.sent.at(-1)).toEqual(expect.objectContaining({ peerId: MEMBER, shareOperationId: 'op-c', attempt: 1 }));
  });

  it('sends a share signed again only while the store is open and still holds it', async () => {
    // The store closes, or closes and reopens, right after the signing finished.
    for (const reopen of [false, true]) {
      let closeAfterSigning = true;
      const h = harness({
        open: () => {
          if (closeAfterSigning && h.resigned.length === 1) {
            closeAfterSigning = false;
            queueMicrotask(() => {
              h.store.close();
              if (reopen) h.store.reopen();
            });
          }
          return true;
        },
      });
      h.keep('op-a', { signedAt: h.clock.now - PENDING_ROOT_SHARE_RESIGN_AFTER_MS });
      await h.store.tick();
      expect(h.resigned).toEqual(['op-a']);
      expect(h.sent).toEqual([]);
    }

    // The share makes room for a newer one while it is signed again: it is not sent.
    let finishSigning!: (wire: Uint8Array) => void;
    const h = harness({ maxBytes: 30, resign: () => new Promise((resolve) => { finishSigning = resolve; }) });
    h.keep('op-a', { signedAt: h.clock.now - PENDING_ROOT_SHARE_RESIGN_AFTER_MS });
    const pass = h.store.tick();
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(h.resigned).toEqual(['op-a']);
    h.keep('op-b');
    finishSigning(envelopeAt(h.clock.now, 'resigned-op-a'));
    await pass;
    expect(h.sent).toEqual([]);
    await h.fire();
    expect(h.sent).toEqual([expect.objectContaining({ peerId: CURATOR, shareOperationId: 'op-b', attempt: 1 })]);
  });

  it('keeps nothing by a keeper taken before the store closed, even once it reopened', () => {
    const h = harness();
    const input = (shareOperationId: string): PendingRootShareInput<string> => ({
      shareOperationId,
      contextGraphId: GRAPH,
      message: new TextEncoder().encode(`message-${shareOperationId}`),
      wire: new TextEncoder().encode(`wire-${shareOperationId}`),
      signedAt: h.clock.now,
      signer: 'signer',
      peers: [CURATOR],
    });
    const keepLater = h.store.keeper();
    h.store.close();
    h.store.reopen();
    keepLater(input('op-a'));
    expect(h.store.size).toBe(0);
    h.store.keeper()(input('op-b'));
    expect(h.store.snapshot()).toMatchObject([{ shareOperationId: 'op-b', peers: [CURATOR] }]);
  });

  it('sends nothing once closed, keeps none until reopened, and is one store per agent', async () => {
    let open = true;
    const h = harness({ answer: () => 'retryable', open: () => open });
    h.keep('op-6');
    open = false;
    h.clock.now += PENDING_ROOT_SHARE_RETRY_MS;
    await h.fire();
    expect(h.sent).toEqual([]);
    h.store.close();
    expect(h.store.closed).toBe(true);
    expect(h.store.size).toBe(0);
    h.keep('op-7');
    expect(h.store.size).toBe(0);
    h.store.reopen();
    h.keep('op-7');
    expect(h.store.size).toBe(1);

    const agent = {};
    expect(peekPendingRootShares(agent)).toBeUndefined();
    const ports = (): PendingRootSharePorts<string> => ({
      resign: async () => new Uint8Array(),
      send: async () => 'delivered',
      isOpen: () => true,
      logInfo: () => undefined,
      logWarn: () => undefined,
    });
    const store = pendingRootSharesOf(agent, ports);
    expect(pendingRootSharesOf(agent, ports)).toBe(store);
    expect(peekPendingRootShares(agent)).toBe(store);
  });
});
