import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, contextGraphFinalizationTopic, decodeFinalizationMessage,
} from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ANNOUNCEMENT_HOLD_MS, announceOnChainChange, sendHeldAnnouncements } from '../src/announce-on-chain-change.js';
import { DKGAgent } from '../src/dkg-agent.js';
import { PublishMethods } from '../src/dkg-agent-publish.js';

const ASSET = `did:dkg:evm:31337/0x${'ab'.repeat(20)}/7`;

describe('announcing a confirmed publish or update', () => {
  let sent: Array<{ text: string; atMs: number }>;
  let failures: string[];
  let host: { gossip: { publish: (topic: string, data: Uint8Array) => Promise<string[] | undefined> } };

  beforeEach(() => {
    vi.useFakeTimers({ now: 10_000 });
    sent = [];
    failures = [];
    host = { gossip: { publish: async (_topic, data) => {
      sent.push({ text: new TextDecoder().decode(data), atMs: Date.now() - 10_000 });
      return ['a-peer'];
    } } };
  });
  afterEach(() => { vi.useRealTimers(); });

  const announce = (text: string, receiptFoundEarlyAtMs?: number, asset = ASSET) => announceOnChainChange(host, {
    topic: 'topic', encode: () => new TextEncoder().encode(text), asset, onChain: { receiptFoundEarlyAtMs },
    failed: (error) => { failures.push(String(error)); },
  });

  it('goes out at once, and the caller learns to whom, when a regular look found the receipt', async () => {
    await expect(announce('new asset')).resolves.toEqual(['a-peer']);
    expect(sent).toEqual([{ text: 'new asset', atMs: 0 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes out a second after an early look found the receipt, and the caller does not wait', async () => {
    vi.advanceTimersByTime(300); // What the node does between the receipt and the announcement counts.
    await expect(announce('new asset', 10_000)).resolves.toBeUndefined();
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(699);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([{ text: 'new asset', atMs: ANNOUNCEMENT_HOLD_MS }]);
  });

  it('goes out at once when that second is over already, and is never held for longer', async () => {
    vi.advanceTimersByTime(ANNOUNCEMENT_HOLD_MS);
    await expect(announce('late', 10_000)).resolves.toEqual(['a-peer']);
    // The clock was set back by an hour after the receipt was found.
    await announce('clock', Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(ANNOUNCEMENT_HOLD_MS);
    expect(sent.map(({ text }) => text)).toEqual(['late', 'clock']);
  });

  it('goes out although the request that made it has failed since', async () => {
    const request = (async () => {
      await announce('new asset', Date.now());
      throw new Error('the caller has gone');
    })();
    await expect(request).rejects.toThrow('the caller has gone');
    await vi.advanceTimersByTimeAsync(ANNOUNCEMENT_HOLD_MS);
    expect(sent).toHaveLength(1);
  });

  it('keeps the order of the updates of one asset, and holds up no other asset', async () => {
    await announce('version 2', Date.now());
    await vi.advanceTimersByTimeAsync(400);
    // A regular look found this one, so by itself it would go out now.
    await expect(announce('version 3', undefined, ASSET.toUpperCase())).resolves.toBeUndefined();
    await announce('version 4', Date.now());
    await expect(announce('another asset', undefined, 'other')).resolves.toEqual(['a-peer']);
    expect(sent.map(({ text }) => text)).toEqual(['another asset']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent.slice(1)).toEqual([
      { text: 'version 2', atMs: 1_000 }, { text: 'version 3', atMs: 1_000 }, { text: 'version 4', atMs: 1_400 },
    ]);
    // Nothing is left behind: the next one goes out at once again.
    await expect(announce('version 5')).resolves.toEqual(['a-peer']);
  });

  it('sends what is held at once when the node stops, in order, and the stop waits for it', async () => {
    let finishSend!: () => void;
    const publish = host.gossip.publish;
    host.gossip.publish = async (topic, data) => {
      await new Promise<void>((resolve) => { finishSend = resolve; });
      return publish(topic, data);
    };
    await announce('version 2', Date.now());
    await announce('version 3', Date.now());
    let stopped = false;
    const stop = sendHeldAnnouncements(host.gossip)!.then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    finishSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ text: 'version 2', atMs: 0 }]);
    expect(stopped).toBe(false);
    finishSend();
    await stop;
    expect(sent.map(({ text, atMs }) => [text, atMs])).toEqual([['version 2', 0], ['version 3', 0]]);
    expect(vi.getTimerCount()).toBe(0);

    // A publish that ends while the node stops is not held any more; the next start has a gossip manager of its own.
    host.gossip.publish = publish;
    await expect(announce('version 4', Date.now())).resolves.toEqual(['a-peer']);
    host = { gossip: { publish } };
    await expect(announce('version 5', Date.now())).resolves.toBeUndefined();
  });

  it('has nothing to wait for at the stop when nothing is held, and holds nothing after it', async () => {
    expect(sendHeldAnnouncements(undefined)).toBeUndefined();
    await announce('sent at once');
    expect(sendHeldAnnouncements(host.gossip)).toBeUndefined();
    await expect(announce('during the stop', Date.now())).resolves.toEqual(['a-peer']);
  });

  it('reports a send that fails, held or not, and never rejects', async () => {
    host.gossip.publish = async () => { throw new Error('no peers'); };
    await expect(announce('now')).resolves.toEqual([]);
    await expect(announce('held', Date.now())).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(ANNOUNCEMENT_HOLD_MS);
    expect(failures).toEqual(['Error: no peers', 'Error: no peers']);
    Object.defineProperty(host, 'gossip', { get: () => { throw new Error('not started'); } });
    await expect(announce('no session', Date.now())).resolves.toEqual([]);
    expect(failures).toHaveLength(3);
  });
});

describe('a node that found a receipt early', () => {
  it('answers the publish of shared content at once and tells the others a second after the receipt', async () => {
    const sent: Array<{ topic: string; ual: string; atMs: number }> = [];
    const result = {
      status: 'confirmed', kaId: 7n, ual: ASSET, merkleRoot: new Uint8Array(32), kaManifest: [],
      onChainResult: {
        txHash: `0x${'aa'.repeat(32)}`, blockNumber: 5, blockTimestamp: 1, txIndex: 0, batchId: 7n, startKAId: 7n, endKAId: 7n,
        publisherAddress: `0x${'ab'.repeat(20)}`, receiptFoundEarlyAtMs: 0,
      },
    };
    const host = {
      log: { info: vi.fn(), warn: vi.fn() }, chain: {}, getContextGraphOnChainId: async () => '1',
      createV10ACKProvider: () => undefined, _resolveInlineEncryption: async () => ({}),
      publisher: { publishFromSharedMemory: async () => {
        result.onChainResult.receiptFoundEarlyAtMs = Date.now();
        return result;
      } },
      gossip: { publish: async (topic: string, data: Uint8Array) => {
        sent.push({ topic, ual: decodeFinalizationMessage(data).ual, atMs: Date.now() });
      } },
    };
    await expect(PublishMethods.prototype.publishFromSharedMemory.call(
      host as never, 'sports', 'all', { contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION },
    )).resolves.toBe(result);
    expect(sent).toEqual([]);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    expect(sent[0]).toMatchObject({ topic: contextGraphFinalizationTopic('sports'), ual: ASSET });
    expect(sent[0]!.atMs - result.onChainResult.receiptFoundEarlyAtMs).toBeGreaterThanOrEqual(ANNOUNCEMENT_HOLD_MS - 5);
  });

  const startedAgent = async (): Promise<DKGAgent> => {
    const agent = await DKGAgent.create({
      name: 'StopsWithAnnouncements', nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0,
      chainAdapter: new MockChainAdapter('mock:31337'), store: new OxigraphStore(), randomSamplingUseWorkerThread: false,
    });
    await agent.start();
    return agent;
  };

  it('stops as before when it holds nothing', async () => {
    const agent = await startedAgent();
    const { node, inFlightSubstrateFanOuts } = agent as unknown as {
      node: { stop: () => Promise<void> }; inFlightSubstrateFanOuts: Set<Promise<void>>;
    };
    const track = vi.spyOn(inFlightSubstrateFanOuts, 'add');
    const publish = vi.spyOn(agent.gossip, 'publish');
    const closeNetwork = vi.spyOn(node, 'stop');
    await agent.stop();
    expect(track).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(closeNetwork).toHaveBeenCalledOnce();
  });

  it('sends what it holds before its network closes when it stops', async () => {
    const agent = await startedAgent();
    const steps: string[] = [];
    let stoppingAt = Infinity;
    const node = (agent as unknown as { node: { stop: () => Promise<void> } }).node;
    const stopNode = node.stop.bind(node);
    node.stop = async () => { steps.push('network closes'); await stopNode(); };
    vi.spyOn(agent.gossip, 'publish').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      steps.push(Date.now() - stoppingAt < 900 ? 'announced at once' : 'announced late');
      return [];
    });
    await announceOnChainChange(agent, {
      topic: 'topic', encode: () => new Uint8Array(1), asset: ASSET, onChain: { receiptFoundEarlyAtMs: Date.now() + 3_600_000 },
      failed: (error) => { steps.push(String(error)); },
    });
    expect(steps).toEqual([]);
    stoppingAt = Date.now();
    await agent.stop();
    expect(steps).toEqual(['announced at once', 'network closes']);
  });
});
