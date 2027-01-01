import { describe, expect, it, vi } from 'vitest';
import {
  classifySwmFanoutPeerOutcome,
  createSwmFanoutPeerSelector,
  SWM_FANOUT_PEER_NEGATIVE_TTL_MS,
  type SelectSwmFanoutPeersInput,
} from '../src/swm/swm-fanout-peer-selection.js';
import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';

describe('active SWM fanout peer selection', () => {
  it('prefers known-good public peers and bounds unknown probes', () => {
    const selector = createSwmFanoutPeerSelector({ unknownProbeLimit: 2 });
    selector.record('cg', 'peer-b', 'good', 100);

    const result = selector.select({
      contextGraphId: 'cg',
      carriedByCatalog: false,
      candidatePeers: ['peer-a', 'peer-b', 'peer-c', 'peer-d'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    });

    expect(result.knownGoodPeers).toEqual(['peer-b']);
    expect(result.unknownProbedPeers).toEqual(['peer-a', 'peer-c']);
    expect(result.selectedPeers).toEqual(['peer-b', 'peer-a', 'peer-c']);
  });

  it('excludes recent non-terminal and failed public peers during the negative TTL', () => {
    const selector = createSwmFanoutPeerSelector({ unknownProbeLimit: 3 });
    selector.record('cg', 'peer-non-terminal', 'nonTerminal', 100);
    selector.record('cg', 'peer-failed', 'failed', 100);
    selector.record('cg', 'peer-unsupported', 'unsupported', 100);

    const result = selector.select({
      contextGraphId: 'cg',
      carriedByCatalog: false,
      candidatePeers: ['peer-non-terminal', 'peer-failed', 'peer-unsupported', 'peer-unknown'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    });

    expect(result.selectedPeers).toEqual(['peer-unknown']);
    expect(result.skippedRecentPeers).toEqual(['peer-non-terminal', 'peer-failed', 'peer-unsupported']);
  });

  it('does not fall back to recent negative public peers when no unknown peer exists', () => {
    const selector = createSwmFanoutPeerSelector({ unknownProbeLimit: 3 });
    selector.record('cg', 'peer-a', 'nonTerminal', 100);

    const result = selector.select({
      contextGraphId: 'cg',
      carriedByCatalog: false,
      candidatePeers: ['peer-a'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    });

    expect(result.selectedPeers).toEqual([]);
    expect(result.skippedRecentPeers).toEqual(['peer-a']);
  });

  it('applies a catalog transport failure to every route until the negative TTL expires', () => {
    for (const carriedByCatalog of [true, false]) {
      const selector = createSwmFanoutPeerSelector({ negativeTtlMs: 100 });
      selector.recordDelivery('cg', { peerId: 'a', outcome: 'failed' }, { stage: 'initial', carriedByCatalog: true }, 0);
      const input = { contextGraphId: 'cg', candidatePeers: ['a'], enumerationSource: 'topic-subscribers' as const, carriedByCatalog };
      expect(selector.select({ ...input, now: 99 }).skippedRecentPeers).toEqual(['a']);
      expect(selector.select({ ...input, now: 100 }).selectedPeers).toEqual(['a']);
    }
  });

  it('expires the catalog-only refusal without forgetting a healthy subgraph route', () => {
    const selector = createSwmFanoutPeerSelector({ negativeTtlMs: 100 });
    const base = { contextGraphId: 'cg', candidatePeers: ['a'], enumerationSource: 'topic-subscribers' as const };
    selector.record('cg', 'a', 'good', 0);
    selector.recordDelivery('cg', { peerId: 'a', outcome: 'rejected' }, { stage: 'initial', carriedByCatalog: true }, 1);
    expect(selector.select({ ...base, now: 99 }).knownGoodPeers).toEqual(['a']);
    expect(selector.select({ ...base, now: 99 })).toEqual(selector.select({ ...base, carriedByCatalog: false, now: 99 }));
    expect(selector.select({ ...base, now: 100, carriedByCatalog: true }).selectedPeers).toEqual([]);
    expect(selector.select({ ...base, now: 101, carriedByCatalog: true }).selectedPeers).toEqual(['a']);
  });

  it('keeps the original catalog deadline across a successful subgraph delivery', () => {
    const selector = createSwmFanoutPeerSelector({ negativeTtlMs: 100 });
    const base = { contextGraphId: 'cg', candidatePeers: ['a'], enumerationSource: 'topic-subscribers' as const };
    selector.recordDelivery('cg', { peerId: 'a', outcome: 'rejected' }, { stage: 'initial', carriedByCatalog: true }, 1);
    selector.recordDelivery('cg', { peerId: 'a', outcome: 'delivered' }, { stage: 'initial', carriedByCatalog: false }, 75);
    expect(selector.select({ ...base, now: 100 }).knownGoodPeers).toEqual(['a']);
    expect(selector.select({ ...base, now: 100, carriedByCatalog: true }).selectedPeers).toEqual([]);
    expect(selector.select({ ...base, now: 101, carriedByCatalog: true }).selectedPeers).toEqual(['a']);
  });

  it('retries a skipped public peer after the negative TTL expires', () => {
    const selector = createSwmFanoutPeerSelector();
    selector.record('cg', 'peer-a', 'failed', 100);

    expect(selector.select({
      contextGraphId: 'cg',
      carriedByCatalog: false,
      candidatePeers: ['peer-a'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    }).selectedPeers).toEqual([]);

    expect(selector.select({
      contextGraphId: 'cg',
      carriedByCatalog: false,
      candidatePeers: ['peer-a'],
      enumerationSource: 'topic-subscribers',
      now: 100 + SWM_FANOUT_PEER_NEGATIVE_TTL_MS + 1,
    }).selectedPeers).toEqual(['peer-a']);
  });

  it('keeps different context graphs and peers isolated', () => {
    const selector = createSwmFanoutPeerSelector();
    selector.record('cg-a', 'peer-a', 'failed', 100);

    expect(selector.select({
      contextGraphId: 'cg-b',
      carriedByCatalog: false,
      candidatePeers: ['peer-a'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    }).selectedPeers).toEqual(['peer-a']);

    expect(selector.select({
      contextGraphId: 'cg-a',
      carriedByCatalog: false,
      candidatePeers: ['peer-b'],
      enumerationSource: 'topic-subscribers',
      now: 101,
    }).selectedPeers).toEqual(['peer-b']);
  });

  it('leaves curated allowlist fanout unchanged', () => {
    const selector = createSwmFanoutPeerSelector();
    selector.record('curated-cg', 'offline-allowlist-peer', 'failed', 100);

    const result = selector.select({
      contextGraphId: 'curated-cg',
      carriedByCatalog: false,
      candidatePeers: ['offline-allowlist-peer', 'online-allowlist-peer'],
      enumerationSource: 'allowlist',
      now: 101,
    });

    expect(result.selectedPeers).toEqual(['offline-allowlist-peer', 'online-allowlist-peer']);
    expect(result.skippedRecentPeers).toEqual([]);
  });

  it('classifies active substrate outcomes for selector accounting', () => {
    expect(classifySwmFanoutPeerOutcome({ outcome: 'delivered', error: '' })).toBe('good');
    expect(classifySwmFanoutPeerOutcome({ outcome: 'retryable', error: '' })).toBe('nonTerminal');
    expect(classifySwmFanoutPeerOutcome({ outcome: 'queued', error: '' })).toBe('nonTerminal');
    expect(classifySwmFanoutPeerOutcome({ outcome: 'inFlight', error: '' })).toBe('nonTerminal');
    expect(classifySwmFanoutPeerOutcome({ outcome: 'failed', error: 'dial timeout' })).toBe('failed');
    expect(classifySwmFanoutPeerOutcome({ outcome: 'failed', error: 'protocol not supported' })).toBe('unsupported');
  });

  it('watchdog top-up records non-terminal outcomes and rearms once', async () => {
    const recordSwmFanoutPeerRecord = vi.fn();
    const rearmWatchdog = vi.fn();
    const selector = createSwmFanoutPeerSelector({ unknownProbeLimit: 3 });
    const fakeAgent = fakeTopUpAgent({
      selector,
      sendReliable: vi.fn(async () => ({
        delivered: false,
        queued: true,
        attempts: 1,
        messageId: 'm-peer-a',
        error: 'queued for retry',
        nextAttemptAtMs: 200,
      })),
      recordSwmFanoutPeerRecord,
      rearmWatchdog,
    });

    await SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(fakeAgent, {
      shareOperationId: 'op',
      cgId: 'cg',
      payload: new Uint8Array([1]),
      missingPeers: ['peer-a'],
    });

    expect(recordSwmFanoutPeerRecord).toHaveBeenCalledWith('cg', expect.objectContaining({
      peerId: 'peer-a',
      outcome: 'queued',
    }), { stage: 'watchdog', carriedByCatalog: false });
    expect(rearmWatchdog).toHaveBeenCalledWith('op');
    expect(selector.select({
      contextGraphId: 'cg', candidatePeers: ['peer-a'], carriedByCatalog: false, enumerationSource: 'topic-subscribers',
    }).skippedRecentPeers).toEqual(['peer-a']);
  });

  it('reserves the negative TTL for queued watchdog attempts', () => {
    const selector = createSwmFanoutPeerSelector({ negativeTtlMs: 100 });
    const queued = { peerId: 'a', outcome: 'queued' as const };
    selector.recordDelivery('cg', queued, { stage: 'initial', carriedByCatalog: false }, 0);
    expect(selector.get('cg', 'a', 1)).toBeUndefined();
    selector.recordDelivery('cg', queued, { stage: 'early', carriedByCatalog: false }, 1);
    expect(selector.get('cg', 'a', 2)).toBeUndefined();
    selector.recordDelivery('cg', queued, { stage: 'watchdog', carriedByCatalog: false }, 2);
    expect(selector.get('cg', 'a', 3)).toBe('nonTerminal');
    expect(selector.get('cg', 'a', 102)).toBeUndefined();
  });

  it('keeps a queued early attempt eligible for delivery on the regular watchdog', async () => {
    const selector = createSwmFanoutPeerSelector();
    const sendReliable = vi.fn()
      .mockResolvedValueOnce({ delivered: false, queued: true, attempts: 1, messageId: 'early', error: 'queued' })
      .mockResolvedValueOnce({ delivered: true, queued: false, attempts: 1, messageId: 'regular' });
    const record = vi.fn();
    const sender = fakeTopUpAgent({ selector, now: 5, sendReliable, recordSwmFanoutPeerRecord: record });
    const input = { shareOperationId: 'op', cgId: 'cg', payload: new Uint8Array([1]), missingPeers: ['peer-a'] };
    await SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(sender, { ...input, sooner: true });
    expect(record.mock.calls[0]?.[2].stage).toBe('early');
    expect(selector.get('cg', 'peer-a', 5)).toBeUndefined();
    await SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(sender, input);
    expect(sendReliable).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]?.[2].stage).toBe('watchdog');
    expect(selector.get('cg', 'peer-a', 5)).toBe('good');
  });

  it('skips a catalog refusal on watchdog retries only until cooldown expires', async () => {
    const selector = createSwmFanoutPeerSelector({ negativeTtlMs: 100 });
    selector.recordDelivery('cg', { peerId: 'peer-a', outcome: 'rejected' }, { stage: 'initial', carriedByCatalog: true }, 0);
    const sendReliable = vi.fn(async () => ({ delivered: true, queued: false, attempts: 1, messageId: 'm' }));
    const retry = (now: number) => SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(
      fakeTopUpAgent({ selector, now, sendReliable, carriedByCatalog: true }),
      { shareOperationId: 'op', cgId: 'cg', payload: new Uint8Array([1]), missingPeers: ['peer-a'] },
    );
    await retry(99);
    expect(sendReliable).not.toHaveBeenCalled();
    await retry(100);
    expect(sendReliable).toHaveBeenCalledOnce();
  });

  it('watchdog top-up skips a recent non-terminal peer inside TTL', async () => {
    const sendReliable = vi.fn();
    const selector = createSwmFanoutPeerSelector({ unknownProbeLimit: 3 });
    selector.record('cg', 'peer-a', 'nonTerminal', 100);
    const fakeAgent = fakeTopUpAgent({
      selector,
      now: 101,
      sendReliable,
    });

    await SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(fakeAgent, {
      shareOperationId: 'op',
      cgId: 'cg',
      payload: new Uint8Array([1]),
      missingPeers: ['peer-a'],
    });

    expect(sendReliable).not.toHaveBeenCalled();
  });
});

function fakeTopUpAgent(input: {
  selector: ReturnType<typeof createSwmFanoutPeerSelector>;
  now?: number;
  carriedByCatalog?: boolean;
  sendReliable: ReturnType<typeof vi.fn>;
  recordSwmFanoutPeerRecord?: ReturnType<typeof vi.fn>;
  rearmWatchdog?: ReturnType<typeof vi.fn>;
}) {
  return {
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
    isPeerDialable: vi.fn(async () => true),
    messenger: {
      sendReliable: input.sendReliable,
    },
    swmAckQuorum: {
      inspect: vi.fn(() => ({
        shareOperationId: 'op',
        cgId: 'cg',
        expectedMembers: ['peer-a'],
        acked: [],
        ackPct: 0,
        watchdogFired: true,
        startedAtMs: 0,
        watchdogArmedAtMs: 0,
        watchdogMs: 30_000,
        deadlineHardMs: 300_000,
        enumerationSource: 'topic-subscribers',
        carriedByCatalog: input.carriedByCatalog === true,
      })),
      onAck: vi.fn(),
      dropPeer: vi.fn(),
      rearmWatchdog: input.rearmWatchdog ?? vi.fn(),
      declinedForNowNoter: vi.fn(() => vi.fn()),
      topUpMessageId: vi.fn(() => 'swm-topup-op-peer-a'),
    },
    selectSwmFanoutPeersForActiveShare: (selectionInput: SelectSwmFanoutPeersInput) => (
      input.selector.select({ ...selectionInput, now: input.now })
    ),
    recordSwmFanoutPeerRecord: (...args: Parameters<typeof input.selector.recordDelivery>) => {
      input.recordSwmFanoutPeerRecord?.(...args);
      input.selector.recordDelivery(args[0], args[1], args[2], input.now);
    },
    recordSwmFanoutPeerOutcome: (graph: string, peer: string, outcome: Parameters<typeof input.selector.record>[2]) =>
      input.selector.record(graph, peer, outcome, input.now),
  };
}
