import { describe, expect, it, vi } from 'vitest';
import { Contract, ethers } from 'ethers';
import { HubRotationPoller } from '../src/hub-rotation-poller.js';
import { RPC_LOG_SCAN_TIMEOUT_MS, RPC_READ_STALL_TIMEOUT_MS } from '../src/evm-adapter-constants.js';
import { RpcFailoverClient } from '../src/rpc-failover-client.js';

const HUB_ADDRESS = '0x0000000000000000000000000000000000000001';

const ROTATION_EVENTS = [
  'event ContractChanged(string contractName, address newContractAddress)',
  'event NewContract(string contractName, address newContractAddress)',
  'event ContractRemoved(string contractName, address contractAddress)',
  'event AssetStorageChanged(string contractName, address newContractAddress)',
  'event NewAssetStorage(string contractName, address newContractAddress)',
  'event AssetStorageRemoved(string contractName, address contractAddress)',
];

function hubInterface(events = ROTATION_EVENTS): ethers.Interface {
  return new ethers.Interface(events);
}

function hubContract(iface = hubInterface()): Contract {
  return { interface: iface } as unknown as Contract;
}

function rotationLog(
  iface: ethers.Interface,
  eventName: string,
  contractName: string,
  blockNumber: number,
  marker: string,
  index = 0,
): ethers.Log {
  const encoded = iface.encodeEventLog(iface.getEvent(eventName)!, [
    contractName,
    '0x00000000000000000000000000000000000000c1',
  ]);
  return {
    blockNumber,
    blockHash: `0x${marker.repeat(32)}`,
    transactionHash: `0x${(Number.parseInt(marker, 16) + 1).toString(16).padStart(2, '0').repeat(32)}`,
    index,
    topics: encoded.topics,
    data: encoded.data,
  } as ethers.Log;
}

function logsInRange(logs: ethers.Log[], filter: { fromBlock: number; toBlock: number }): ethers.Log[] {
  return logs.filter((log) => log.blockNumber >= filter.fromBlock && log.blockNumber <= filter.toBlock);
}

async function flushAsyncWork(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function failoverReadProvider(providers: unknown[]) {
  const client = new RpcFailoverClient(
    () => providers.map((provider, index) => ({
      providerForRequest: async () => provider as any,
      rpcUrl: `https://rpc-${index}.example`,
    })),
    () => 'evm:31337',
  );
  return client.read.bind(client);
}

describe('HubRotationPoller', () => {
  it('records startup head without log reads and stop cancels the scheduled poll', async () => {
    vi.useFakeTimers({ now: 0 });
    const provider = {
      getBlockNumber: vi.fn(async () => 1_000),
      getLogs: vi.fn(async () => []),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      poller.start(hubContract(), HUB_ADDRESS);
      expect(poller.isStarted).toBe(true);
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      poller.stop();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();
      expect(onContractName).not.toHaveBeenCalled();
      expect(poller.isStarted).toBe(false);
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('ignores a delayed in-flight poll result after stop', async () => {
    const iface = hubInterface();
    const delayedLog = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_000, '70');
    let releasePoll!: () => void;
    let pollEntered!: () => void;
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
    const pollEnteredPromise = new Promise<void>((resolve) => { pollEntered = resolve; });
    const provider = {
      getBlockNumber: vi.fn(async () => 1_000),
      getLogs: vi.fn(async () => {
        pollEntered();
        await pollGate;
        return [delayedLog];
      }),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      const pendingPoll = poller.pollOnce();
      await pollEnteredPromise;

      poller.stop();
      releasePoll();
      await pendingPoll;

      expect(provider.getBlockNumber.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(provider.getLogs).toHaveBeenCalledTimes(1);
      expect(onContractName).not.toHaveBeenCalled();
      expect(poller.isStarted).toBe(false);
    } finally {
      poller.stop();
    }
  });

  it('never issues the wide log scan when stop lands during the head read', async () => {
    const iface = hubInterface();
    const rotation = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_000, '71');
    let releaseHead!: () => void;
    let headEntered!: () => void;
    const headGate = new Promise<void>((resolve) => { releaseHead = resolve; });
    const headEnteredPromise = new Promise<void>((resolve) => { headEntered = resolve; });
    let headReads = 0;
    const provider = {
      getBlockNumber: vi.fn(async () => {
        headReads += 1;
        // The first read is the poller's non-blocking startup baseline; gate the
        // poll's own head probe so stop() can land while it is in flight.
        if (headReads >= 2) {
          headEntered();
          await headGate;
        }
        return 1_000;
      }),
      getLogs: vi.fn(async () => [rotation]),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();
      const pendingPoll = poller.pollOnce();
      await headEnteredPromise;

      poller.stop();
      releaseHead();
      await pendingPoll;

      expect(provider.getLogs).not.toHaveBeenCalled();
      expect(onContractName).not.toHaveBeenCalled();
    } finally {
      poller.stop();
    }
  });

  it('quarantines a repeated dispatch failure so later blocks still converge', async () => {
    const iface = hubInterface();
    const bad = rotationLog(iface, 'ContractChanged', 'ShardingTable', 1_000, '72', 0);
    const later = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '73', 0);
    let head = 1_000;
    const provider = { getBlockNumber: vi.fn(async () => head), getLogs: vi.fn(async () => head === 1_000 ? [bad] : [bad, later]) };
    const onContractName = vi.fn((name: string) => { if (name === 'ShardingTable') throw new Error('permanent callback failure'); });
    const onDispatchFailure = vi.fn();
    const poller = new HubRotationPoller({ readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000, reorgBufferBlocks: 50, onContractName, onDispatchFailure });
    try {
      poller.start(hubContract(iface), HUB_ADDRESS); await flushAsyncWork();
      await expect(poller.pollOnce()).rejects.toThrow('permanent callback failure');
      await expect(poller.pollOnce()).rejects.toThrow('permanent callback failure');
      head = 1_001;
      await poller.pollOnce();
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
      expect(onDispatchFailure).toHaveBeenCalledTimes(1);
      await poller.pollOnce();
      expect(onContractName).toHaveBeenCalledTimes(4);
    } finally { poller.stop(); }
  });

  it('re-delivers the whole batch when a dispatch callback throws (at-least-once)', async () => {
    const iface = hubInterface();
    const first = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_000, '72', 0);
    const second = rotationLog(iface, 'ContractChanged', 'ShardingTable', 1_000, '72', 1);
    const provider = {
      getBlockNumber: vi.fn(async () => 1_000),
      getLogs: vi.fn(async () => [first, second]),
    };
    let failOnShardingTable = true;
    const onContractName = vi.fn((name: string) => {
      if (failOnShardingTable && name === 'ShardingTable') throw new Error('consumer blew up');
    });
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();

      await expect(poller.pollOnce()).rejects.toThrow('consumer blew up');
      expect(onContractName.mock.calls.map(([name]) => name)).toEqual([
        'ContextGraphs',
        'ShardingTable',
      ]);

      // Nothing was committed, so the next poll replays the batch from the top —
      // including the log that already dispatched successfully.
      failOnShardingTable = false;
      await poller.pollOnce();
      expect(onContractName.mock.calls.map(([name]) => name)).toEqual([
        'ContextGraphs',
        'ShardingTable',
        'ContextGraphs',
        'ShardingTable',
      ]);

      // Once a batch commits, its logs stay deduped.
      await poller.pollOnce();
      expect(onContractName).toHaveBeenCalledTimes(4);
    } finally {
      poller.stop();
    }
  });

  it('recovers after a failed periodic poll', async () => {
    vi.useFakeTimers({ now: 0 });
    const hub = hubContract();
    const rotation = hub.interface.encodeEventLog(hub.interface.getEvent('ContractChanged')!, [
      'ContextGraphs',
      '0x00000000000000000000000000000000000000c1',
    ]);
    let head = 1_000;
    let getLogsCalls = 0;
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async () => {
        getLogsCalls++;
        if (getLogsCalls === 1) throw new Error('temporary getLogs failure');
        if (getLogsCalls === 2) {
          return [{
            blockNumber: 1_001,
            blockHash: '0x' + '51'.repeat(32),
            transactionHash: '0x' + '52'.repeat(32),
            index: 0,
            topics: rotation.topics,
            data: rotation.data,
          }];
        }
        return [];
      }),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hub, HUB_ADDRESS);
      await Promise.resolve();

      head = 1_001;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onContractName).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
      expect(provider.getLogs).toHaveBeenCalledTimes(2);
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('dispatches pure contract and asset-storage removals from the live fallback', async () => {
    const iface = hubInterface();
    const logs = [
      rotationLog(iface, 'ContractRemoved', 'ContextGraphs', 1_001, '53'),
      rotationLog(iface, 'AssetStorageRemoved', 'ContextGraphStorage', 1_001, '54', 1),
    ];
    const provider = {
      getBlockNumber: vi.fn(async () => 1_001),
      getLogs: vi.fn(async (filter: any) => logsInRange(logs, filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();
      await poller.pollOnce();

      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
      expect(onContractName).toHaveBeenCalledWith('ContextGraphStorage');
      expect(provider.getLogs.mock.calls[0][0].topics[0]).toEqual(
        ROTATION_EVENTS.map((event) => iface.getEvent(event.slice(6, event.indexOf('(')))!.topicHash),
      );
    } finally {
      poller.stop();
    }
  });

  it('times out a stalled scheduled log scan and retries the same cursor range', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    const hub = hubContract(iface);
    const rotation = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '80');
    let head = 1_000;
    let getLogsCalls = 0;
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => {
        getLogsCalls++;
        if (getLogsCalls === 1) return new Promise<ethers.Log[]>(() => { /* hung RPC */ });
        return logsInRange([rotation], filter);
      }),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([provider]),
      intervalMs: 1_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hub, HUB_ADDRESS);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(provider.getLogs).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(RPC_LOG_SCAN_TIMEOUT_MS - 1);
      expect(provider.getLogs).toHaveBeenCalledTimes(1);
      expect(onContractName).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await flushAsyncWork();

      head = 1_001;
      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsyncWork();

      expect(provider.getLogs).toHaveBeenCalledTimes(2);
      expect(provider.getLogs.mock.calls[1][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_001,
      });
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('times out a stalled scheduled head read and retries without scanning logs', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    const rotation = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '82');
    let headCalls = 0;
    const provider = {
      getBlockNumber: vi.fn(async () => {
        headCalls++;
        if (headCalls === 1) return new Promise<number>(() => { /* hung RPC */ });
        return 1_001;
      }),
      getLogs: vi.fn(async (filter: any) => logsInRange([rotation], filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([provider]),
      intervalMs: 1_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(RPC_READ_STALL_TIMEOUT_MS - 1);
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await flushAsyncWork();

      await vi.advanceTimersByTimeAsync(1_000);
      await flushAsyncWork();

      expect(provider.getBlockNumber.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(provider.getLogs.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(provider.getLogs.mock.calls[0][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_001,
      });
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('lets read-provider failover reach a healthy backup after a stalled primary log scan', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    const rotation = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '84');
    const primary = {
      getBlockNumber: vi.fn(async () => 1_001),
      getLogs: vi.fn(async () => new Promise<ethers.Log[]>(() => { /* hung primary */ })),
    };
    const backup = {
      getBlockNumber: vi.fn(async () => 1_001),
      getLogs: vi.fn(async (filter: any) => logsInRange([rotation], filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([primary, backup]),
      intervalMs: 1_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(primary.getLogs).toHaveBeenCalledTimes(1);
      expect(backup.getLogs).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(RPC_LOG_SCAN_TIMEOUT_MS + 1);
      await flushAsyncWork();

      expect(backup.getLogs).toHaveBeenCalledTimes(1);
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent starts into a single scheduled poller', async () => {
    vi.useFakeTimers({ now: 0 });
    const provider = {
      getBlockNumber: vi.fn(async () => 1_000),
      getLogs: vi.fn(async () => []),
    };
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName: vi.fn(),
    });

    try {
      const firstStart = poller.start(hubContract(), HUB_ADDRESS);
      const secondStart = poller.start(hubContract(), HUB_ADDRESS);

      await Promise.all([firstStart, secondStart]);

      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(provider.getBlockNumber.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(provider.getLogs).toHaveBeenCalledTimes(1);
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('defers startup log reads to the first buffered poll', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    let head = 1_000;
    const logs = [
      rotationLog(iface, 'NewContract', 'RandomSampling', 1_000, '10'),
      rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '12'),
    ];
    const readCalls: Array<{ label: string; opts: unknown }> = [];
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => logsInRange(logs, filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (label, fn, opts) => {
        readCalls.push({ label, opts });
        return fn(provider as any);
      },
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();

      expect(onContractName).not.toHaveBeenCalled();
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      head = 1_001;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(provider.getBlockNumber.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(provider.getLogs).toHaveBeenCalledTimes(1);
      expect(provider.getLogs.mock.calls[0][0]).toMatchObject({
        address: HUB_ADDRESS,
        fromBlock: 951,
        toBlock: 1_001,
      });
      expect(provider.getLogs.mock.calls[0][0].topics[0]).toEqual(
        ROTATION_EVENTS.map((event) => iface.getEvent(event.slice(6, event.indexOf('(')))!.topicHash),
      );
      // `skipPreferred` pins the poller's endpoint-stickiness transparency
      // (Mechanism B): a background head/log probe at the ~TTL cadence must not
      // re-probe or clear the preferred backend the read/write paths rely on.
      expect(readCalls.find((call) => call.label === 'Hub rotation poll getBlockNumber')?.opts)
        .toEqual({ policy: 'watchdogPointRead', skipPreferred: true });
      // Uncapped per attempt: each physical eth_getLogs of the (possibly split)
      // window carries the watchdog deadline itself.
      expect(readCalls.find((call) => call.label === 'Hub rotation poll getLogs')?.opts)
        .toEqual({ policy: 'durablePagedLogScan', skipPreferred: true });
      // The STARTUP head read (recordInitialHead, fired on poller.start) is a
      // SEPARATE carve-out site — pin it independently, since a regression that
      // dropped `skipPreferred` there would not be caught by the periodic-poll
      // assertion above (different label).
      expect(readCalls.find((call) => call.label === 'Hub rotation poll initial getBlockNumber')?.opts)
        .toEqual({ policy: 'watchdogPointRead', skipPreferred: true });
      expect(onContractName.mock.calls.map((call) => call[0])).toEqual([
        'RandomSampling',
        'ContextGraphs',
      ]);
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('keeps post-start rotations visible when the first interval fires after the reorg buffer', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    let head = 1_000;
    const rotation = rotationLog(iface, 'ContractChanged', 'KnowledgeAssetsLifecycle', 1_001, '18');
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => logsInRange([rotation], filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      expect(provider.getLogs).not.toHaveBeenCalled();

      head = 1_052;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(provider.getLogs).toHaveBeenCalledTimes(1);
      expect(provider.getLogs.mock.calls[0][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_052,
      });
      expect(onContractName).toHaveBeenCalledWith('KnowledgeAssetsLifecycle');
    } finally {
      poller.stop();
      vi.useRealTimers();
    }
  });

  it('fits a long catch-up window to the provider span cap instead of failing every poll', async () => {
    const iface = hubInterface();
    let head = 1_000;
    const logs = [
      rotationLog(iface, 'ContractChanged', 'ContextGraphStorage', 2_500, '31'),
      rotationLog(iface, 'AssetStorageChanged', 'KnowledgeAssets', 10_900, '32'),
    ];
    const ranges: Array<[number, number]> = [];
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: { fromBlock: number; toBlock: number }) => {
        ranges.push([filter.fromBlock, filter.toBlock]);
        if (filter.toBlock - filter.fromBlock + 1 > 2_000) {
          throw new Error('eth_getLogs is limited to a 2,000 range');
        }
        return logsInRange(logs, filter);
      }),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([provider]),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      // Let the endpoint validation and initial-head promise chain settle before advancing the head.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
      // The host slept for ~5.5 hours of 2-second blocks.
      head = 11_000;
      await poller.pollOnce();

      expect(ranges).toEqual([
        [951, 11_000],
        [951, 2_950], [2_951, 4_950], [4_951, 6_950], [6_951, 8_950], [8_951, 10_950],
        [10_951, 11_000],
      ]);
      expect(onContractName.mock.calls).toEqual([['ContextGraphStorage'], ['KnowledgeAssets']]);

      // The window advanced: the next poll is a normal tail read.
      head = 11_010;
      await poller.pollOnce();
      expect(ranges.at(-1)).toEqual([10_951, 11_010]);
    } finally {
      poller.stop();
      log.mockRestore();
    }
  });

  it('gives each request of a split catch-up window its own watchdog deadline', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    let head = 1_000;
    const logs = [
      rotationLog(iface, 'ContractChanged', 'ContextGraphStorage', 2_500, '31'),
      rotationLog(iface, 'AssetStorageChanged', 'KnowledgeAssets', 10_900, '32'),
    ];
    const ranges: Array<[number, number]> = [];
    // Healthy but slow, on a one-RPC node: every request takes 10s, so the
    // seven requests of the fitted window are 70s — past one 30s budget.
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: { fromBlock: number; toBlock: number }) => {
        ranges.push([filter.fromBlock, filter.toBlock]);
        await new Promise((resolve) => { setTimeout(resolve, 10_000); });
        if (filter.toBlock - filter.fromBlock + 1 > 2_000) {
          throw new Error('eth_getLogs is limited to a 2,000 range');
        }
        return logsInRange(logs, filter);
      }),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([provider]),
      // Far beyond the test: only the explicit poll below runs.
      intervalMs: 3_600_000,
      reorgBufferBlocks: 50,
      onContractName,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await vi.advanceTimersByTimeAsync(1);
      head = 11_000;
      let settled = false;
      const poll = poller.pollOnce().finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(RPC_LOG_SCAN_TIMEOUT_MS + 1_000);
      // Past one watchdog deadline, the window is still being read.
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(7 * 10_000);
      await poll;

      expect(ranges).toHaveLength(7);
      expect(onContractName.mock.calls).toEqual([['ContextGraphStorage'], ['KnowledgeAssets']]);
    } finally {
      poller.stop();
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it('still fails a hung request of the window over after its own watchdog deadline', async () => {
    vi.useFakeTimers({ now: 0 });
    const iface = hubInterface();
    let head = 1_000;
    const logs = [
      rotationLog(iface, 'ContractChanged', 'ContextGraphStorage', 2_500, '31'),
      rotationLog(iface, 'AssetStorageChanged', 'KnowledgeAssets', 10_900, '32'),
    ];
    const primary = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: { fromBlock: number; toBlock: number }) => {
        if (filter.toBlock - filter.fromBlock + 1 > 2_000) {
          throw new Error('eth_getLogs is limited to a 2,000 range');
        }
        // The second chunk of the window never answers.
        if (filter.fromBlock > 2_950) return new Promise<never>(() => {});
        return logsInRange(logs, filter);
      }),
    };
    const backup = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: { fromBlock: number; toBlock: number }) => logsInRange(logs, filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: failoverReadProvider([primary, backup]),
      intervalMs: 3_600_000,
      reorgBufferBlocks: 50,
      onContractName,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await vi.advanceTimersByTimeAsync(1);
      head = 11_000;
      const poll = poller.pollOnce();

      await vi.advanceTimersByTimeAsync(RPC_LOG_SCAN_TIMEOUT_MS - 1_000);
      expect(backup.getLogs).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      await poll;

      expect(primary.getLogs.mock.calls.map(([filter]) => [filter.fromBlock, filter.toBlock])).toEqual([
        [951, 11_000], [951, 2_950], [2_951, 4_950],
      ]);
      expect(backup.getLogs.mock.calls.map(([filter]) => [filter.fromBlock, filter.toBlock])).toEqual([
        [951, 11_000],
      ]);
      expect(onContractName.mock.calls).toEqual([['ContextGraphStorage'], ['KnowledgeAssets']]);
    } finally {
      poller.stop();
      log.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('applies replacement logs inside the reorg buffer', async () => {
    const iface = hubInterface();
    let head = 1_000;
    const logs = [
      rotationLog(iface, 'ContractChanged', 'UntrackedAtStartup', 1_000, '20'),
    ];
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => logsInRange(logs, filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      await poller.pollOnce();
      expect(onContractName).toHaveBeenCalledWith('UntrackedAtStartup');

      logs.splice(0, logs.length, rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_000, '22'));
      head = 1_001;
      await poller.pollOnce();

      expect(provider.getLogs).toHaveBeenCalledTimes(2);
      expect(provider.getLogs.mock.calls[1][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_001,
      });
      expect(onContractName).toHaveBeenCalledTimes(2);
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
    }
  });

  it('processes a new rotation log at the previous cursor block', async () => {
    const iface = hubInterface();
    let head = 1_000;
    let exposeReorgLog = false;
    const log = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_000, '40');
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => (
        exposeReorgLog ? logsInRange([log], filter) : []
      )),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      await poller.pollOnce();

      exposeReorgLog = true;
      head = 1_001;
      await poller.pollOnce();

      expect(provider.getLogs).toHaveBeenCalledTimes(2);
      expect(provider.getLogs.mock.calls[1][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_001,
      });
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
    }
  });

  it('deduplicates logs across overlapping buffered polls', async () => {
    const iface = hubInterface();
    let head = 1_000;
    let logs: ethers.Log[] = [];
    const repeatedLog = rotationLog(iface, 'ContractChanged', 'ContextGraphs', 1_001, '60');
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (filter: any) => logsInRange(logs, filter)),
    };
    const onContractName = vi.fn();
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName,
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);

      logs = [repeatedLog];
      head = 1_001;
      await poller.pollOnce();

      head = 1_002;
      await poller.pollOnce();

      expect(onContractName).toHaveBeenCalledTimes(1);
      expect(onContractName).toHaveBeenCalledWith('ContextGraphs');
    } finally {
      poller.stop();
    }
  });

  it('does not move the high-water mark backwards when the next head is lower', async () => {
    const iface = hubInterface();
    let head = 1_000;
    const provider = {
      getBlockNumber: vi.fn(async () => head),
      getLogs: vi.fn(async (_filter: any) => []),
    };
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName: vi.fn(),
    });

    try {
      await poller.start(hubContract(iface), HUB_ADDRESS);
      await poller.pollOnce();

      head = 900;
      await poller.pollOnce();

      head = 1_001;
      await poller.pollOnce();

      expect(provider.getLogs).toHaveBeenCalledTimes(3);
      expect(provider.getLogs.mock.calls[1][0]).toMatchObject({
        fromBlock: 850,
        toBlock: 900,
      });
      expect(provider.getLogs.mock.calls[2][0]).toMatchObject({
        fromBlock: 951,
        toBlock: 1_001,
      });
    } finally {
      poller.stop();
    }
  });

  it('quarantines each failing record across batch retries so later rotations progress', async () => {
    const iface = hubInterface();
    const badNames = Array.from({ length: 10 }, (_, i) => `Broken${i}`);
    const logs = [...badNames, 'Healthy'].map((name, i) =>
      rotationLog(iface, 'ContractChanged', name, 1001, (i + 1).toString(16).padStart(2, '0')));
    let head = 1000;
    const provider = { getBlockNumber: async () => head,
      getLogs: async (filter: any) => logsInRange(logs, filter) };
    const delivered = vi.fn((name: string) => { if (name !== 'Healthy') throw new Error(name); });
    const warning = vi.fn();
    const poller = new HubRotationPoller({ readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000, reorgBufferBlocks: 50, onContractName: delivered, onDispatchFailure: warning });
    try {
      poller.start(hubContract(iface), HUB_ADDRESS);
      await flushAsyncWork();
      head = 1001;
      for (let retry = 0; retry < 20; retry++) await expect(poller.pollOnce()).rejects.toThrow(/Broken/);
      await poller.pollOnce();
      for (const name of badNames) expect(delivered.mock.calls.filter(call => call[0] === name)).toHaveLength(3);
      expect(delivered.mock.calls.filter(call => call[0] === 'Healthy')).toHaveLength(1);
      expect(warning).toHaveBeenCalledTimes(10);
      await poller.pollOnce();
      expect(delivered).toHaveBeenCalledTimes(31);
    } finally { poller.stop(); }
  });

  it('refuses a partial Hub rotation event ABI before scheduling reads', async () => {
    const iface = hubInterface([
      'event NewContract(string contractName, address newContractAddress)',
      'event ContractChanged(string contractName, address newContractAddress)',
      'event NewAssetStorage(string contractName, address newContractAddress)',
      'event AssetStorageChanged(string contractName, address newContractAddress)',
      'event ContractRemoved(string contractName, address contractAddress)',
    ]);
    const provider = {
      getBlockNumber: vi.fn(async () => 1_000),
      getLogs: vi.fn(async () => []),
    };
    const poller = new HubRotationPoller({
      readProvider: async (_label, fn) => fn(provider as any),
      intervalMs: 30_000,
      reorgBufferBlocks: 50,
      onContractName: vi.fn(),
    });

    expect(() => poller.start(hubContract(iface), HUB_ADDRESS))
      .toThrow('Hub ABI is missing required rotation event AssetStorageRemoved');

    expect(provider.getBlockNumber).not.toHaveBeenCalled();
    expect(provider.getLogs).not.toHaveBeenCalled();
    expect(poller.isStarted).toBe(false);
  });
});
