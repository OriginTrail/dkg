// SPDX-License-Identifier: Apache-2.0

/**
 * Background requests somebody waits for ('awaited'): which permits they may
 * take beyond the background share, what they leave to foreground work and to
 * other background work, and that their contract views travel apart.
 */
import { Contract, ethers } from 'ethers';
import type { JsonRpcProvider } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { BackgroundContractReadBatching, MULTICALL3_ADDRESS } from '../src/evm-background-read-batching.js';
import { RpcRequestGovernor, type RpcRequestGovernorPolicyInput } from '../src/rpc-request-governor.js';
import {
  activeRpcRequestContext, withDetachedRpcRequestContext, withRpcRequestContext, type RpcRequestContext,
} from '../src/rpc-request-transport.js';
import { MULTICALL3_RUNTIME_CODE } from './fixtures/multicall3-runtime-code.js';

const awaitedScope = <T>(fn: () => T, signal?: AbortSignal): T => withRpcRequestContext(
  { requestClass: 'background', admissionPriority: 'awaited', ...(signal ? { signal } : {}) }, fn,
);

describe('awaited background requests', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });

  /** The shipped budget: 10 a second, burst 20, of which background work has 2 a second, burst 4. */
  function budget(policy: RpcRequestGovernorPolicyInput = { startupJitterMs: 0 }, random = 0) {
    const governor = new RpcRequestGovernor(policy, { clock: {
      now: () => Date.now(), random: () => random,
      setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (timer) => clearTimeout(timer),
    } });
    const admitted = { awaited: 0, background: 0, foreground: 0 };
    const ask = (kind: keyof typeof admitted, count: number, signal?: AbortSignal) => {
      for (let i = 0; i < count; i += 1) {
        const request = () => governor.acquireActiveRequest();
        const asked = kind === 'awaited' ? awaitedScope(request, signal) : withRpcRequestContext({ requestClass: kind }, request);
        void asked.then(() => { admitted[kind] += 1; }, () => undefined);
      }
    };
    return { governor, admitted, ask };
  }

  it('are sent at the whole rate while nothing else asks, and others at the background rate', async () => {
    const waited = budget();
    waited.ask('awaited', 40);
    const plain = budget();
    plain.ask('background', 40);
    await vi.advanceTimersByTimeAsync(3_050);
    // Four at once and then 2 a second, against 10 a second: a permit that would be lost, as it arrives.
    expect(waited.admitted.awaited).toBeGreaterThanOrEqual(30);
    expect(waited.admitted.awaited).toBeLessThanOrEqual(38);
    expect(plain.admitted.background).toBe(10);
  });

  it('leave a publish that starts beside them the whole burst but for one request', async () => {
    const { governor, admitted, ask } = budget({ startupJitterMs: 30_000 }, 0.99);
    ask('awaited', 100);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(admitted.awaited).toBeGreaterThanOrEqual(20);
    expect(governor.snapshot().availableTokens).toBeGreaterThanOrEqual(19);
    ask('foreground', 19);
    await vi.advanceTimersByTimeAsync(0);
    expect(admitted.foreground).toBe(19);
    // The awaited ones wait until the bucket is full again.
    const before = admitted.awaited;
    await vi.advanceTimersByTimeAsync(1_800);
    expect(admitted.awaited).toBe(before);
    await vi.advanceTimersByTimeAsync(400);
    expect(admitted.awaited).toBeGreaterThan(before);
  });

  it('take nothing from other background work', async () => {
    const alone = budget();
    alone.ask('background', 40);
    const beside = budget();
    beside.ask('background', 40);
    beside.ask('awaited', 15);
    await vi.advanceTimersByTimeAsync(5_050);
    expect(alone.admitted.background).toBe(14);
    expect(beside.admitted.background).toBe(14);
    expect(beside.admitted.awaited).toBe(15);
  });

  it('are not held by the start-up delay, which other background work still waits out', async () => {
    const { admitted, ask } = budget({ startupJitterMs: 30_000 }, 0.5);
    ask('background', 2);
    ask('awaited', 6);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(admitted).toMatchObject({ awaited: 6, background: 0 });
    await vi.advanceTimersByTimeAsync(14_100);
    expect(admitted.background).toBe(2);
  });

  it('go on with the background share while foreground work uses all the rest', async () => {
    const { admitted, ask } = budget();
    ask('foreground', 60);
    ask('awaited', 10);
    await vi.advanceTimersByTimeAsync(3_000);
    // Never more than the background class may have beside it: its burst, and then 2 a second.
    expect(admitted.awaited).toBeGreaterThanOrEqual(2);
    expect(admitted.awaited).toBeLessThanOrEqual(8);
    expect(admitted.foreground).toBeGreaterThanOrEqual(42);
  });

  it('end their wait with their caller, and the next in line goes on', async () => {
    const { governor, admitted, ask } = budget();
    const caller = new AbortController();
    ask('awaited', 8);
    ask('awaited', 5, caller.signal);
    ask('awaited', 1);
    caller.abort(new Error('left'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(admitted.awaited).toBe(9);
    expect(governor.snapshot().cancelled).toBe(5);
  });

  it('change nothing in the foreground class', async () => {
    const governor = new RpcRequestGovernor({ startupJitterMs: 0 });
    await Promise.all(Array.from({ length: 20 }, () => governor.acquire('foreground', undefined, 'awaited')));
    expect(governor.snapshot()).toMatchObject({ foregroundAdmitted: 20, backgroundAdmitted: 0 });
  });
});

describe('contract views of awaited background requests', () => {
  const kas = new Contract(`0x${'a1'.repeat(20)}`, loadAbi('DKGKnowledgeAssets'));
  const ROOT = `0x${'5e'.repeat(32)}`;
  const turn = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  const background = <T>(fn: () => T): T => withRpcRequestContext({ requestClass: 'background' }, fn);
  const awaited = { requestClass: 'background', admissionPriority: 'awaited' } as const;

  function batching() {
    const sent: { readonly context: RpcRequestContext; readonly calls: number }[] = [];
    const codeReads: RpcRequestContext[] = [];
    let release: () => void = () => undefined;
    let held: Promise<void> | undefined;
    const made = new BackgroundContractReadBatching({
      readContract: async (_descriptor, contract, fn) => {
        expect(contract.target).toBe(MULTICALL3_ADDRESS);
        return fn({ aggregate3: { staticCall: async (calls: unknown[]) => {
          sent.push({ context: activeRpcRequestContext(), calls: calls.length });
          if (activeRpcRequestContext().admissionPriority === undefined) await held;
          return calls.map(() => ({
            success: true, returnData: kas.interface.encodeFunctionResult('getLatestMerkleRoot', [ROOT]),
          }));
        } } } as unknown as Contract);
      },
      readProvider: async (_label, fn) => {
        codeReads.push(activeRpcRequestContext());
        return fn({ getCode: async () => MULTICALL3_RUNTIME_CODE } as unknown as JsonRpcProvider);
      },
      isEnabled: () => true,
    });
    const root = (kaId: bigint) => made.tryRead<string>({
      view: { contract: kas, label: 'kas.getLatestMerkleRoot', method: 'getLatestMerkleRoot', batchable: true },
      args: [kaId], direct: async () => { throw new Error('not reached'); },
    });
    return {
      made, sent, codeReads, root,
      hold(): void { held = new Promise((resolve) => { release = resolve; }); },
      release: () => release(),
    };
  }

  it('share a request with each other, and do not wait for one of other background work', async () => {
    const b = batching();
    expect(awaitedScope(() => b.root(1n))).toBeUndefined();
    await turn();
    expect(b.codeReads).toEqual([awaited]);
    b.hold();
    const others = background(() => b.root(1n))!;
    await turn();
    await expect(Promise.all([awaitedScope(() => b.root(2n)), awaitedScope(() => b.root(3n))])).resolves.toEqual([ROOT, ROOT]);
    expect(b.sent).toEqual([{ context: { requestClass: 'background' }, calls: 1 }, { context: awaited, calls: 2 }]);
    b.release();
    await expect(others).resolves.toBe(ROOT);
  });

  it('look for the shared contract on their own when a caller sends its own aggregate request', async () => {
    const b = batching();
    const call = { target: kas.target as string, callData: kas.interface.encodeFunctionData('getLatestMerkleRoot', [1n]) };
    const answer = await awaitedScope(() => b.made.aggregateAtBlock(() => [call], 7, async (contract, request) => {
      expect(contract.target).toBe(MULTICALL3_ADDRESS);
      void request;
      return [{ success: true, returnData: ethers.ZeroHash }];
    }));
    expect(answer).toHaveLength(1);
    expect(b.codeReads).toEqual([awaited]);
    await expect(awaitedScope(() => b.made.checkedMulticall3())).resolves.toBeDefined();
  });

  it('are the only detached work that is given a priority', () => {
    expect(awaitedScope(() => withDetachedRpcRequestContext('background', activeRpcRequestContext)))
      .toEqual({ requestClass: 'background' });
    expect(withDetachedRpcRequestContext('background', activeRpcRequestContext, 'awaited')).toEqual(awaited);
  });
});
