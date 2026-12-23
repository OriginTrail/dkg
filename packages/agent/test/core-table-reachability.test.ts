import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TABLE_BACKGROUND_RETRY_MS,
  CORE_TABLE_DIAL_CONCURRENCY,
  CORE_TABLE_DIAL_FAILURE_MEMORY_MS,
  CORE_TABLE_DIAL_PHASE_MS,
  CORE_TABLE_DIAL_TIMEOUT_MS,
  CoreTableReachability,
  type CoreTableReachabilityPorts,
} from '../src/p2p/core-table-reachability.js';

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

function errorWithCode(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function harness(connect: CoreTableReachabilityPorts['connect']) {
  let now = 5_000_000;
  const connected = new Set<string>();
  const quarantined = new Set<string>();
  const ports: CoreTableReachabilityPorts = {
    isConnected: (peerId) => connected.has(peerId),
    isQuarantined: (peerId) => quarantined.has(peerId),
    connect: vi.fn(connect),
    now: () => now,
  };
  return { ports, connected, quarantined, reach: new CoreTableReachability(ports), advance(ms: number) { now += ms; } };
}

afterEach(() => { vi.useRealTimers(); });

describe('CoreTableReachability', () => {
  it('dials unconnected members strongest first, at most eight at a time', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const h = harness(async (peerId) => {
      order.push(peerId);
      peak = Math.max(peak, ++active);
      await flush();
      active--;
    });
    h.connected.add('already');
    const targets = Array.from({ length: 12 }, (_, i) => ({ peerId: `core-${i}`, stakeRank: 11 - i }));
    const result = await h.reach.reach([...targets, { peerId: 'already', stakeRank: 0 }, { peerId: 'core-3', stakeRank: 8 }]);
    expect(peak).toBe(CORE_TABLE_DIAL_CONCURRENCY);
    expect(order).toEqual(targets.map((target) => target.peerId).reverse());
    expect([...result.dialed].sort()).toEqual(targets.map((target) => target.peerId).sort());
    expect(result.unreachable.size).toBe(0);
    expect(h.ports.connect).not.toHaveBeenCalledWith('already', expect.anything());
  });

  it('leaves a slot occupied if a dial ignores cancellation, but ends the round on time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = harness(() => new Promise<void>(() => {}));
    h.ports.now = () => Date.now();
    const targets = Array.from({ length: 25 }, (_, i) => ({ peerId: `slow-${i}`, stakeRank: i }));
    const pending = h.reach.reach(targets);
    await vi.advanceTimersByTimeAsync(CORE_TABLE_DIAL_PHASE_MS);
    expect((await pending).unreachable.size).toBe(25);
    expect(h.ports.connect).toHaveBeenCalledTimes(CORE_TABLE_DIAL_CONCURRENCY);
  });

  it('gives each dial at most 8 s and the whole phase 20 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = harness((_peer, timeoutMs) => new Promise<void>((_, reject) => {
      setTimeout(() => reject(errorWithCode('DIAL_FAILED')), timeoutMs);
    }));
    h.ports.now = () => Date.now();
    const targets = Array.from({ length: CORE_TABLE_DIAL_CONCURRENCY * 3 + 1 }, (_, i) => ({ peerId: `slow-${i}`, stakeRank: i }));
    const pending = h.reach.reach(targets);
    await flush();
    expect(h.ports.connect).toHaveBeenCalledTimes(CORE_TABLE_DIAL_CONCURRENCY);
    await vi.advanceTimersByTimeAsync(CORE_TABLE_DIAL_TIMEOUT_MS);
    await flush();
    expect(h.ports.connect).toHaveBeenCalledTimes(CORE_TABLE_DIAL_CONCURRENCY * 2);
    expect(h.ports.connect).toHaveBeenLastCalledWith('slow-15', CORE_TABLE_DIAL_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(CORE_TABLE_DIAL_TIMEOUT_MS);
    await flush();
    expect(h.ports.connect).toHaveBeenCalledTimes(CORE_TABLE_DIAL_CONCURRENCY * 3);
    expect(h.ports.connect).toHaveBeenLastCalledWith('slow-23', CORE_TABLE_DIAL_PHASE_MS - 2 * CORE_TABLE_DIAL_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(CORE_TABLE_DIAL_PHASE_MS - 2 * CORE_TABLE_DIAL_TIMEOUT_MS);
    await flush();
    const result = await pending;
    // The last member found the phase over and was not dialed at all.
    expect(h.ports.connect).toHaveBeenCalledTimes(CORE_TABLE_DIAL_CONCURRENCY * 3);
    expect(result.dialed.size).toBe(0);
    expect(new Set(result.unreachable.values())).toEqual(new Set(['dial-failed']));
    expect(result.unreachable.size).toBe(targets.length);
  });

  it('skips quarantined members and names the reason a dial failed', async () => {
    const h = harness(async (peerId) => {
      if (peerId === 'probe-failed') throw errorWithCode('NETWORK_ADMISSION_PROBE_FAILED');
      if (peerId === 'rejected') throw errorWithCode('NETWORK_ADMISSION_REJECTED');
      if (peerId === 'rejected-quarantined') {
        h.quarantined.add(peerId);
        throw errorWithCode('NETWORK_ADMISSION_REJECTED');
      }
      if (peerId === 'unreachable') throw errorWithCode('PEER_NOT_FOUND');
      if (peerId === 'odd') throw 'no error object';
    });
    h.quarantined.add('quarantined');
    const result = await h.reach.reach(
      ['quarantined', 'probe-failed', 'rejected', 'rejected-quarantined', 'unreachable', 'odd', 'fine']
        .map((peerId, stakeRank) => ({ peerId, stakeRank })),
    );
    expect(Object.fromEntries(result.unreachable)).toEqual({
      quarantined: 'quarantined',
      'probe-failed': 'not-admitted',
      rejected: 'not-admitted',
      'rejected-quarantined': 'quarantined',
      unreachable: 'dial-failed',
      odd: 'dial-failed',
    });
    expect([...result.dialed]).toEqual(['fine']);
    expect(h.ports.connect).not.toHaveBeenCalledWith('quarantined', expect.anything());
  });

  it('retries a member that failed lately in the background, at most once a minute, and never drops it', async () => {
    let up = false;
    let release: (() => void) | undefined;
    const h = harness(async (peerId) => {
      if (!up) throw errorWithCode('DIAL_FAILED');
      await new Promise<void>((resolve) => { release = resolve; });
      h.connected.add(peerId);
    });
    const target = [{ peerId: 'flaky', stakeRank: 0 }];
    expect(Object.fromEntries((await h.reach.reach(target)).unreachable)).toEqual({ flaky: 'dial-failed' });
    expect(h.ports.connect).toHaveBeenCalledTimes(1);

    h.advance(CORE_TABLE_BACKGROUND_RETRY_MS - 1);
    expect(Object.fromEntries((await h.reach.reach(target)).unreachable)).toEqual({ flaky: 'dial-failed' });
    expect(h.ports.connect).toHaveBeenCalledTimes(1);

    up = true;
    h.advance(1);
    const round = await h.reach.reach(target);
    expect(Object.fromEntries(round.unreachable)).toEqual({ flaky: 'dial-failed' });
    expect(h.ports.connect).toHaveBeenCalledTimes(2);
    await h.reach.reach(target);
    expect(h.ports.connect).toHaveBeenCalledTimes(2);
    release?.();
    await flush();
    const after = await h.reach.reach(target);
    expect(after.unreachable.size).toBe(0);
    expect(h.ports.connect).toHaveBeenCalledTimes(2);
  });

  it('dials a member again in the round once its failure is old', async () => {
    let fail = true;
    const h = harness(async () => { if (fail) throw errorWithCode('DIAL_FAILED'); });
    const target = [{ peerId: 'late', stakeRank: 0 }];
    await h.reach.reach(target);
    fail = false;
    h.advance(CORE_TABLE_DIAL_FAILURE_MEMORY_MS);
    expect([...(await h.reach.reach(target)).dialed]).toEqual(['late']);
  });

  it('bounds simultaneous background retries and gives fresh targets first use of the slots', async () => {
    let retry = false;
    const seen: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const h = harness(async (id) => {
      if (!retry) throw errorWithCode('DIAL_FAILED');
      seen.push(id);
      if (id !== 'fresh') await blocked;
    });
    const targets = Array.from({ length: 20 }, (_, i) => ({ peerId: `retry-${i}`, stakeRank: i }));
    await h.reach.reach(targets);
    retry = true;
    h.advance(CORE_TABLE_BACKGROUND_RETRY_MS);
    await h.reach.reach([...targets, { peerId: 'fresh', stakeRank: 99 }]);
    await flush();
    const competing = h.reach.reach([{ peerId: 'another', stakeRank: 1 }]);
    await flush();
    expect(seen[0]).toBe('fresh');
    expect(seen.slice(1)).toHaveLength(CORE_TABLE_DIAL_CONCURRENCY);
    release();
    expect((await competing).dialed.has('another')).toBe(true);
  });

  it('shares one dial between rounds that run at once', async () => {
    let release!: () => void;
    const h = harness(() => new Promise<void>((resolve) => { release = resolve; }));
    const target = [{ peerId: 'shared', stakeRank: 0 }];
    const both = Promise.all([h.reach.reach(target), h.reach.reach(target)]);
    await flush();
    release();
    const [first, second] = await both;
    expect(h.ports.connect).toHaveBeenCalledTimes(1);
    expect([...first.dialed, ...second.dialed]).toEqual(['shared', 'shared']);
  });

  it('keeps at most 1024 remembered failures', async () => {
    const h = harness(async () => { throw errorWithCode('DIAL_FAILED'); });
    await h.reach.reach(Array.from({ length: 1025 }, (_, i) => ({ peerId: `gone-${i}`, stakeRank: i })));
    expect(h.ports.connect).toHaveBeenCalledTimes(1025);
    await h.reach.reach([{ peerId: 'gone-0', stakeRank: 0 }, { peerId: 'gone-1024', stakeRank: 1 }]);
    // The oldest failure was forgotten, so that member is dialed again in the round.
    expect(h.ports.connect).toHaveBeenCalledTimes(1026);
    expect(h.ports.connect).toHaveBeenLastCalledWith('gone-0', CORE_TABLE_DIAL_TIMEOUT_MS);
  });
});
