import { describe, expect, it, vi } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { ensureCuratorConnected, reconnectRestoredCurators } from '../src/curator-peer-connection.js';

const CURATOR_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const OTHER_PEER_ID = '12D3KooWR5C8ajtPigVGnBwDGTZ4XAtCepRs2WCgfPuBPrgGqcNK';
const CONTEXT = { kind: 'sync', id: 'curator-connection-test', startedAt: 0 } as OperationContext;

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
});

it('cancels the active reconnect on stop without starting the next curator', async () => {
  const stop = new AbortController();
  const connect = vi.fn((_peer: string, { signal }: { signal?: AbortSignal } = {}) =>
    new Promise<never>((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    }));
  const routes = new Map([CURATOR_PEER_ID, OTHER_PEER_ID].map(id => [id, `/ip4/127.0.0.1/tcp/9090/p2p/${id}`]));
  const done = reconnectRestoredCurators({ ...makeAgent(), peerResolver: { connect } }, routes, stop.signal, CONTEXT);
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
  const agent = makeAgent();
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
    const routes = new Map([CURATOR_PEER_ID, OTHER_PEER_ID].map(id => [id, `/ip4/127.0.0.1/tcp/9090/p2p/${id}`]));
    const done = reconnectRestoredCurators({ ...agent, peerResolver: { connect } }, routes, node.signal, CONTEXT);
    expect(timeout).toHaveBeenCalledWith(25_000);
    expect(connect).toHaveBeenCalledOnce();
    first.abort(new DOMException('Deadline reached', 'TimeoutError'));
    await done;
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(connected).toEqual([OTHER_PEER_ID]);
    expect(node.signal.aborted).toBe(false);
  } finally {
    timeout.mockRestore();
  }
});
