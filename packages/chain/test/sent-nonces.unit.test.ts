// SPDX-License-Identifier: Apache-2.0
/**
 * A write is prepared only by an endpoint that has seen the wallet's last transaction.
 * What stands in for the chain and the endpoints: helpers/simulated-wallet-chain.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignerWriteRegistry } from '../src/signer-write-state.js';
import { NONCE_WAIT_MS, SentNonces } from '../src/sent-nonces.js';
import { TRANSACTION_LOOKUP_REPEAT_MS } from '../src/transaction-lookup.js';
import { fakeClock, settled, simulatedWalletChain as setup, type SimulatedEndpoint } from './helpers/simulated-wallet-chain.js';

const catchesUpAfter = (endpoint: SimulatedEndpoint, ms: number, behind = 1) => {
  endpoint.behind = behind;
  setTimeout(() => { endpoint.behind = 0; }, ms);
};

describe('a write after a transaction of this node', () => {
  let warnings: string[];

  beforeEach(() => { warnings = fakeClock(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['explicit', 'default'])('isolates independent ledgers with the same chain ID (%s registry)', async mode => {
    const runtime = () => setup(mode === 'explicit' ? { signerWrites: new SignerWriteRegistry() } : {});
    const first = runtime();
    const other = runtime();
    expect((await settled(first.write())).error).toBeUndefined();
    const second = await settled(other.write());
    expect(second.error).toBeUndefined();
    expect(second.tookMs).toBeLessThan(NONCE_WAIT_MS);
    expect(other.endpoints[0].asked.count).toBe(1);
    expect(first.sent()).toEqual(['12 other']);
    expect(other.sent()).toEqual(['12 other']);
  });

  it('uses a single preparation floor and registration history across address casing', async () => {
    const sent = new SentNonces();
    sent.accepted('0xAb', 12);
    expect(await sent.prepare('0xaB', 'publish', async wait => !!wait)).toBe(true);
    sent.acceptedRegistration('0xaB', 13, '0x01');
    expect(sent.usedByAnother('0xAb', 13, '0x01')).toBe(false);
    expect(sent.usedByAnother('0xAb', 13, '0x02')).toBe(true);
    expect(sent.usedByAnother('0xaB', 12, '0x01')).toBe(true);
  });

  it('does not spend the stale allowance the first adapter already consumed', async () => {
    const signerWrites = new SignerWriteRegistry();
    const node = setup({ signerWrites });
    const queue = setup({ signerWrites, ledger: node.chain });
    expect((await settled(node.publish())).error).toBeUndefined();
    catchesUpAfter(queue.endpoints[0], 2_000);
    expect((await settled(queue.publish())).error).toBeUndefined();
    expect(queue.sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(queue.reverted()).toBe(0);
  });

  it('accounts for an unmined spend from another adapter until a later receipt settles it', async () => {
    const signerWrites = new SignerWriteRegistry();
    const node = setup({ signerWrites });
    const queue = setup({ signerWrites, ledger: node.chain });
    expect((await settled(node.publish())).error).toBeUndefined();
    node.leaveAllowance();
    node.chain.blockMs = 30_000;
    expect((await settled(node.publish())).error).toMatchObject({ code: 'RPC_TIMEOUT' });
    node.chain.blockMs = 0;
    expect((await settled(queue.publish())).error).toBeUndefined();
    queue.leaveAllowance();
    expect((await settled(node.publish())).error).toBeUndefined();
    expect(node.sent()).toEqual(['12 approve', '13 publish', '14 publish', '15 approve', '16 publish', '17 publish']);
    expect(node.reverted()).toBe(0);
  });

  it('waits across adapters after the queue drains and the second endpoint is still behind', async () => {
    const signerWrites = new SignerWriteRegistry();
    const node = setup({ signerWrites });
    const queue = setup({ signerWrites, ledger: node.chain });
    expect((await settled(node.write())).error).toBeUndefined();
    catchesUpAfter(queue.endpoints[0], 2_000);
    const queued = await settled(queue.publish());
    expect(queued.error).toBeUndefined();
    expect(queued.tookMs).toBeGreaterThanOrEqual(2_000);
    expect(queue.endpoints[0].asked.count).toBeGreaterThan(2);
    catchesUpAfter(node.endpoints[0], 2_000);
    const next = await settled(node.write());
    expect(next.error).toBeUndefined();
    expect(next.tookMs).toBeGreaterThanOrEqual(2_000);
    expect(node.sent()).toEqual(['12 other', '13 approve', '14 publish', '15 other']);
  });

  it('waits for the endpoint and approves again, when it still shows the allowance the last publish used up', async () => {
    const { chain, endpoints, publish, sent, reverted } = setup();
    expect((await settled(publish())).error).toBeUndefined();
    catchesUpAfter(endpoints[0], 3_000);
    const recorded: Array<{ txHash: string; nonce?: number }> = [];
    const second = await settled(publish((signal) => { recorded.push(signal); }));

    expect(second.error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted()).toBe(0);
    // The write-ahead record is made once and names the publish that was sent.
    expect(recorded).toEqual([{ txHash: chain.sent[3].hash, nonce: 15 }]);
  });

  it('never pairs an estimate from before the last transaction with the nonce after it', async () => {
    const { endpoints, publish, sent, reverted } = setup();
    await settled(publish());
    // The endpoint catches up right after its next estimate, which would be the outdated one.
    const [endpoint] = endpoints;
    endpoint.behind = 1;
    endpoint.onEstimate = () => { endpoint.behind = 0; };
    setTimeout(() => { endpoint.behind = 0; }, 3_000);

    expect((await settled(publish())).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted()).toBe(0);
  });

  it('passes over the endpoint that is behind: it neither prepares nor gets the send first', async () => {
    const { endpoints, publish, sent, reverted } = setup({ endpoints: 2 });
    await settled(publish());
    const [first, second] = endpoints;
    first.behind = 1;
    first.asked = { count: 0, estimate: 0, sends: 0, allowance: 0 };
    const outcome = await settled(publish());

    expect(outcome.error).toBeUndefined();
    expect(outcome.tookMs).toBeLessThanOrEqual(50);
    expect(sent()).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted()).toBe(0);
    expect(first.asked).toMatchObject({ estimate: 0, sends: 0 });
    expect(second.asked.sends).toBe(2);
  });

  it('covers other contract writes of the wallet, before and after a publish', async () => {
    const { endpoints, publish, write, sent } = setup();
    for (const next of [write, publish, write]) {
      catchesUpAfter(endpoints[0], 1_500);
      expect((await settled(next())).error).toBeUndefined();
    }
    expect(sent()).toEqual(['12 other', '13 approve', '14 publish', '15 other']);
  });

  it('counts a write that was mined and reverted: its nonce is used, too', async () => {
    const { chain, endpoints, write, sent } = setup();
    chain.revertNext = true;
    expect((await settled(write())).error).toMatchObject({ code: 'CALL_EXCEPTION' });
    catchesUpAfter(endpoints[0], 1_500);
    expect((await settled(write())).error).toBeUndefined();
    expect(sent()).toEqual(['12 other', '13 other']);
  });

  it('does not compete with an own transaction that is sent but not mined yet', async () => {
    const { chain, endpoints, publish, write, sent, reverted } = setup();
    chain.blockMs = 5_000;
    const first = publish();
    first.catch(() => {});
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sent()).toEqual(['12 approve', '13 publish']);
    // Accepted, not mined for another few seconds, and the endpoint doesn't know it for the next one.
    catchesUpAfter(endpoints[0], 1_500);
    const second = write();
    expect((await settled(Promise.all([first, second]))).error).toBeUndefined();
    expect(sent()).toEqual(['12 approve', '13 publish', '14 other']);
    expect(reverted()).toBe(0);
  });

  it('asks for the count once per write while the endpoint is up to date', async () => {
    const { endpoints, write, sent } = setup();
    for (let i = 0; i < 3; i += 1) expect((await settled(write())).tookMs).toBeLessThanOrEqual(50);
    expect(sent()).toEqual(['12 other', '13 other', '14 other']);
    expect(endpoints[0].asked).toEqual({ count: 3, estimate: 3, sends: 3, allowance: 0 });
    expect(warnings).toEqual([]);
  });

  it('takes a higher count as it is: another program may send from the same wallet', async () => {
    const { chain, write, sent } = setup();
    await settled(write());
    chain.states.push({ next: 20, allowance: {}, minedAt: 0 });
    await settled(write());
    expect(sent()).toEqual(['12 other', '20 other']);
  });

  it('leaves no gap when the transaction is gone from the chain, and waits for it only once', async () => {
    const { chain, write, sent } = setup();
    await settled(write());
    await settled(write());
    chain.states = [{ next: 5, allowance: {}, minedAt: 0 }]; // a local chain that started over, or a removed block
    const after = await settled(write());
    expect(after.error).toBeUndefined();
    expect(after.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + 50);
    expect((await settled(write())).tookMs).toBeLessThanOrEqual(50);
    expect(sent()).toEqual(['12 other', '13 other', '5 other', '6 other']);
  });

  it('fails as before, with nothing sent, when no endpoint catches up in time', async () => {
    const { endpoints, publish, sent } = setup();
    await settled(publish());
    endpoints[0].behind = 1;
    const second = await settled(publish());
    expect(second.error).toMatchObject({ code: 'NONCE_EXPIRED' });
    expect(second.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + TRANSACTION_LOOKUP_REPEAT_MS + 50);
    expect(sent()).toEqual(['12 approve', '13 publish']);
  });

  it('waits once for a transaction that is gone, also when the write after it fails', async () => {
    const { chain, endpoints, write, sent } = setup();
    await settled(write());
    chain.states = [{ next: 12, allowance: {}, minedAt: 0 }]; // the transaction was dropped
    endpoints[0].onEstimate = () => { throw Object.assign(new Error('execution reverted: Paused'), { code: 'CALL_EXCEPTION' }); };
    const failed = await settled(write());
    expect(failed.error).toMatchObject({ code: 'CALL_EXCEPTION' });
    expect(failed.tookMs).toBeGreaterThan(NONCE_WAIT_MS / 2);
    endpoints[0].onEstimate = undefined;
    const after = await settled(write());
    expect(after.error).toBeUndefined();
    expect(after.tookMs).toBeLessThanOrEqual(50);
    expect(sent()).toEqual(['12 other', '12 other']);
  });

  it('goes on waiting when an endpoint fails in between', async () => {
    const { endpoints, write, sent } = setup();
    await settled(write());
    const [endpoint] = endpoints;
    catchesUpAfter(endpoint, 1_500);
    endpoint.onCount = () => {
      if (endpoint.asked.count === 3) throw Object.assign(new Error('503 service unavailable'), { status: 503 });
    };
    expect((await settled(write())).error).toBeUndefined();
    expect(sent()).toEqual(['12 other', '13 other']);
  });

  it('keeps to its limit when the other endpoint hangs', async () => {
    const { endpoints, write, sent } = setup({ endpoints: 2 });
    await settled(write());
    const [first, second] = endpoints;
    first.behind = 1;
    second.onCount = () => new Promise<void>(() => {});
    const outcome = await settled(write());
    // Behind on one, silent on the other: the wait ends, and the write is refused at the used nonce.
    expect(outcome.error).toMatchObject({ code: 'NONCE_EXPIRED' });
    expect(outcome.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + TRANSACTION_LOOKUP_REPEAT_MS + 100);
    expect(sent()).toEqual(['12 other']);
  });
});
