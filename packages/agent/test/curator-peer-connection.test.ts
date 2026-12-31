import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectOpts, OperationContext, PeerConnectionOutcome } from '@origintrail-official/dkg-core';
import { ensureCuratorConnected, reconnectRestoredCurators } from '../src/curator-peer-connection.js';

const CURATOR_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const OTHER_PEER_ID = '12D3KooWR5C8ajtPigVGnBwDGTZ4XAtCepRs2WCgfPuBPrgGqcNK';
const CONTEXT = { kind: 'sync', id: 'curator-connection-test', startedAt: 0 } as OperationContext;
const GRAPHS = ['graph-1', 'graph-2', 'graph-3', 'graph-4'];

/** What a start hands over: a graph for each of these curators, with the address it saved, if any. */
const restored = (...curators: Array<readonly [curatorPeerId: string, address?: string]>) =>
  curators.map(([curatorPeerId, address], index) => ({ contextGraphId: GRAPHS[index]!, curatorPeerId, address }));
/** The same for curators that all have a saved address. */
const routes = (...peers: string[]) =>
  restored(...peers.map(id => [id, `/ip4/127.0.0.1/tcp/9090/p2p/${id}`] as const));

function makeAgent(
  outcome: { status: 'connected'; resolvedAddresses: string[] }
    | { status: 'unresolved'; resolvedAddresses: [] } = {
      status: 'connected', resolvedAddresses: [],
    },
) {
  let connected = false;
  const connect = vi.fn(async () => outcome);
  return {
    node: { libp2p: { getConnections: () => connected
      ? [{ remotePeer: { toString: () => CURATOR_PEER_ID } }]
      : [] } },
    peerResolver: { connect },
    log: { warn: vi.fn(), debug: vi.fn() },
    subscribedContextGraphs: new Map(GRAPHS.map(id => [id, { subscribed: true }])),
    markConnected: () => { connected = true; },
  };
}

describe('curator connection recovery request', () => {
  it('forwards a verified private hint to the canonical resolver', async () => {
    const agent = makeAgent();
    const hint = `/ip4/127.0.0.1/tcp/9090/p2p/${CURATOR_PEER_ID}`;
    await expect(ensureCuratorConnected(
      agent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined, hint,
    )).resolves.toBe(true);
    expect(agent.peerResolver.connect).toHaveBeenCalledOnce();
    expect(agent.peerResolver.connect).toHaveBeenCalledWith(CURATOR_PEER_ID, expect.objectContaining({
      recovery: expect.objectContaining({ verifiedInitialAddress: hint }),
    }));
  });

  it('drops a wrong-target hint while retaining resolver fallback', async () => {
    const agent = makeAgent();
    await expect(ensureCuratorConnected(
      agent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined,
      `/ip4/127.0.0.1/tcp/9090/p2p/${OTHER_PEER_ID}`,
    )).resolves.toBe(true);
    expect(agent.peerResolver.connect).toHaveBeenCalledWith(CURATOR_PEER_ID, expect.objectContaining({
      recovery: expect.objectContaining({ verifiedInitialAddress: undefined }),
    }));
  });

  it('uses the resolver outcome instead of re-reading raw libp2p state', async () => {
    const connectedAgent = makeAgent();
    await expect(ensureCuratorConnected(
      connectedAgent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined,
    )).resolves.toBe(true);

    const unresolvedAgent = makeAgent({ status: 'unresolved', resolvedAddresses: [] });
    await expect(ensureCuratorConnected(
      unresolvedAgent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined,
    )).resolves.toBe(false);
  });

  it('keeps the synchronous read-only connection fast path', () => {
    const agent = makeAgent();
    agent.markConnected();
    expect(ensureCuratorConnected(
      agent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined,
    )).toBe(true);
    expect(agent.peerResolver.connect).not.toHaveBeenCalled();
  });

  it('logs each route the resolver tries at debug level; the warning names the last failure only', async () => {
    const agent = makeAgent();
    agent.peerResolver.connect.mockImplementationOnce(async (_peer: string, options: { log?: (message: string) => void }) => {
      options.log?.('Connection candidate /ip4/10.0.0.4/tcp/4001 failed: timed out');
      throw new Error('failed to connect via relay with status NO_RESERVATION');
    });
    await expect(ensureCuratorConnected(
      agent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined,
    )).resolves.toBe(false);
    expect(agent.log.debug).toHaveBeenCalledWith(CONTEXT, 'Connection candidate /ip4/10.0.0.4/tcp/4001 failed: timed out');
    expect(agent.log.warn).toHaveBeenCalledWith(CONTEXT, expect.stringContaining('NO_RESERVATION'));
  });

  it('warns about a curator that stays offline once, then only of a change, after an hour, or after a connection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const agent = makeAgent();
      let failure = 'no route';
      agent.peerResolver.connect.mockImplementation(async () => {
        if (failure) throw new Error(failure);
        return { status: 'connected', resolvedAddresses: [] };
      });
      const attempt = () => ensureCuratorConnected(agent, CURATOR_PEER_ID, undefined, CONTEXT, () => undefined);
      const warnings = async () => {
        await attempt();
        return agent.log.warn.mock.calls.length;
      };
      expect(await warnings()).toBe(1);
      expect(await warnings()).toBe(1);
      expect(agent.log.debug, 'the rest stay in the debug log').toHaveBeenCalledWith(CONTEXT, expect.stringContaining('no route'));
      failure = 'timed out';
      expect(await warnings()).toBe(2);
      failure = 'no route';
      expect(await warnings(), 'two reasons that take turns').toBe(2);
      vi.advanceTimersByTime(60 * 60_000);
      expect(await warnings()).toBe(3);
      failure = '';
      await expect(attempt()).resolves.toBe(true);
      failure = 'no route';
      expect(await warnings()).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('cancels the active reconnect on stop without starting the next curator', async () => {
  const stop = new AbortController();
  const connect = vi.fn((_peer: string, { signal }: { signal?: AbortSignal } = {}) =>
    new Promise<never>((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    }));
  const agent = { ...makeAgent(), peerResolver: { connect } };
  const done = reconnectRestoredCurators(agent, routes(CURATOR_PEER_ID, OTHER_PEER_ID), stop.signal, CONTEXT);
  expect(connect).toHaveBeenCalledOnce();
  const [peer, options] = connect.mock.calls[0]!;
  expect(peer).toBe(CURATOR_PEER_ID);
  expect(options?.signal?.aborted).toBe(false);
  stop.abort(new Error('node stopped'));
  expect(options?.signal?.aborted).toBe(true);
  expect(options?.signal?.reason).toBe(stop.signal.reason);
  await expect(done).resolves.toBeUndefined();
  expect(connect).toHaveBeenCalledOnce();
}, 2_000);

it('starts the next curator with a fresh deadline after an offline curator times out', async () => {
  const node = new AbortController();
  const first = new AbortController(), second = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(first.signal).mockReturnValueOnce(second.signal);
  const connected: string[] = [];
  const connect = vi.fn(async (peer: string, { signal }: { signal?: AbortSignal } = {}) => {
    if (peer === CURATOR_PEER_ID) {
      await new Promise<void>((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    }
    signal!.throwIfAborted();
    connected.push(peer);
    return { status: 'connected' as const, resolvedAddresses: [] };
  });
  try {
    const agent = { ...makeAgent(), peerResolver: { connect } };
    const done = reconnectRestoredCurators(agent, routes(CURATOR_PEER_ID, OTHER_PEER_ID), node.signal, CONTEXT);
    expect(timeout).toHaveBeenCalledWith(25_000);
    expect(connect).toHaveBeenCalledOnce();
    first.abort(new DOMException('Deadline reached', 'TimeoutError'));
    await vi.waitFor(() => expect(connected).toEqual([OTHER_PEER_ID]));
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(agent.log.warn).toHaveBeenCalledExactlyOnceWith(CONTEXT, expect.stringContaining('Deadline reached'));
    expect(node.signal.aborted).toBe(false);
    // The first curator is due again after a pause, which ends with the node.
    node.abort();
    await done;
  } finally {
    timeout.mockRestore();
  }
});

describe('curators that are offline when the node starts', () => {
  const MINUTE = 60_000;

  /** An agent whose curators are down until `connects` says otherwise: the resolver finds no route or throws, by turns.
   * Notes when each was dialled, in minutes, and where. */
  function makeOfflineAgent(connects: (peer: string, address?: string) => boolean = () => false) {
    const agent = makeAgent();
    const startedAt = Date.now();
    const dials: Array<[peer: string, minute: number, address?: string]> = [];
    const connect = vi.fn(async (peer: string, options?: ConnectOpts): Promise<PeerConnectionOutcome> => {
      const address = options?.recovery?.verifiedInitialAddress;
      const count = dials.push([peer, (Date.now() - startedAt) / MINUTE, address]);
      if (connects(peer, address)) return { status: 'connected', resolvedAddresses: [] };
      if (count % 2 === 0) throw new Error('curator is down');
      return { status: 'unresolved', resolvedAddresses: [] };
    });
    return { ...agent, peerResolver: { connect }, dials };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('are tried again after growing pauses until they answer, with one warning', async () => {
    const agent = makeOfflineAgent(() => agent.dials.length === 7);
    const done = reconnectRestoredCurators(agent, routes(CURATOR_PEER_ID), new AbortController().signal, CONTEXT);
    await vi.advanceTimersByTimeAsync(58 * MINUTE);
    expect(agent.dials.map(([, minute]) => minute)).toEqual([0, 1, 3, 8, 18, 38, 58]);
    await done;

    const failures = (log: typeof agent.log.warn) => log.mock.calls.filter(([, message]) => /Failed to dial curator/.test(message));
    expect(failures(agent.log.warn)).toHaveLength(1);
    expect(failures(agent.log.debug)).toHaveLength(5);

    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(agent.dials).toHaveLength(7);
  });

  it('are left alone once another path connected them', async () => {
    let otherIsUp = false;
    const agent = makeOfflineAgent(peer => peer === OTHER_PEER_ID && otherIsUp);
    const dialsOf = (peer: string) => agent.dials.filter(([dialled]) => dialled === peer).length;
    const done = reconnectRestoredCurators(
      agent, routes(CURATOR_PEER_ID, OTHER_PEER_ID), new AbortController().signal, CONTEXT,
    );
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    expect([dialsOf(CURATOR_PEER_ID), dialsOf(OTHER_PEER_ID)]).toEqual([1, 1]);

    // For example, the curator dials this node during the pause.
    agent.markConnected();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect([dialsOf(CURATOR_PEER_ID), dialsOf(OTHER_PEER_ID)]).toEqual([1, 4]);

    otherIsUp = true;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await done;
    expect([dialsOf(CURATOR_PEER_ID), dialsOf(OTHER_PEER_ID)]).toEqual([1, 5]);
  });

  it('are tried at each address their graphs saved for them, in turn', async () => {
    const [stale, working] = [9090, 9091].map(port => `/ip4/127.0.0.1/tcp/${port}/p2p/${CURATOR_PEER_ID}`);
    const agent = makeOfflineAgent((_peer, address) => address === working);
    const saved = restored(...[stale, undefined, stale, working].map(address => [CURATOR_PEER_ID, address] as const));
    const done = reconnectRestoredCurators(agent, saved, new AbortController().signal, CONTEXT);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(agent.dials).toEqual([[CURATOR_PEER_ID, 0, stale], [CURATOR_PEER_ID, 1, working]]);
    await done;
  });

  it('are looked up by their peer id when no graph saved an address', async () => {
    const agent = makeOfflineAgent(() => agent.dials.length === 2);
    const done = reconnectRestoredCurators(agent, restored([CURATOR_PEER_ID]), new AbortController().signal, CONTEXT);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(agent.dials).toEqual([[CURATOR_PEER_ID, 0, undefined], [CURATOR_PEER_ID, 1, undefined]]);
    await done;
  });

  it('are given up once the node has left all their graphs', async () => {
    const agent = makeOfflineAgent();
    const curatorOfTwoGraphs = routes(CURATOR_PEER_ID, CURATOR_PEER_ID);
    const done = reconnectRestoredCurators(agent, curatorOfTwoGraphs, new AbortController().signal, CONTEXT);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    agent.subscribedContextGraphs.set(GRAPHS[0]!, { subscribed: false });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(agent.dials).toHaveLength(2);
    agent.subscribedContextGraphs.delete(GRAPHS[1]!);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(agent.dials).toHaveLength(2);
    await done;
  });

  it('share one loop per node, however often its graphs are restored', async () => {
    let up = false;
    const agent = makeOfflineAgent(() => up);
    const node = new AbortController();
    const minutesOf = (peer: string) => agent.dials.filter(([dialled]) => dialled === peer).map(([, minute]) => minute);
    const restore = (...peers: string[]) => reconnectRestoredCurators(agent, routes(...peers), node.signal, CONTEXT);
    const loop = restore(CURATOR_PEER_ID);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);

    // Restored again while the loop waits: it takes the new curator along and dials nobody twice.
    const added = restore(CURATOR_PEER_ID, OTHER_PEER_ID);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect([minutesOf(CURATOR_PEER_ID), minutesOf(OTHER_PEER_ID)]).toEqual([[0, 1, 3, 8], [1, 3, 8]]);
    expect(agent.log.warn).toHaveBeenCalledTimes(2);

    up = true;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await Promise.all([loop, added]);
    expect([minutesOf(CURATOR_PEER_ID), minutesOf(OTHER_PEER_ID)]).toEqual([[0, 1, 3, 8, 18], [1, 3, 8, 18]]);

    // That loop is over, so the next restore gets one of its own.
    await restore(OTHER_PEER_ID);
    expect(minutesOf(OTHER_PEER_ID)).toEqual([1, 3, 8, 18, 20.5]);
  });

  it('are given up at once when the node stops during a pause', async () => {
    const agent = makeOfflineAgent();
    const stop = new AbortController();
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const done = reconnectRestoredCurators(agent, routes(CURATOR_PEER_ID, OTHER_PEER_ID), stop.signal, CONTEXT);
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    expect(agent.dials).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
    // The waiting timer must not keep the process alive.
    expect(setTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), MINUTE);
    expect(setTimer.mock.results[0].value.hasRef()).toBe(false);

    stop.abort(new Error('node stopped'));
    await expect(done).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(agent.dials).toHaveLength(2);
  });
});
