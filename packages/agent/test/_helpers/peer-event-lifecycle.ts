import { vi } from 'vitest';
import { TypedEventEmitter } from 'main-event';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { PROTOCOL_SYNC, type OperationContext } from '@origintrail-official/dkg-core';
import type { Rfc64BackgroundWorkDispatcherV1 } from '../../src/rfc64/background-work-dispatcher-v1.js';
import type { PeerSyncSession } from '../../src/sync/peer-sync-session.js';
import { DKGAgent } from '../../src/index.js';
import type { PeerCapabilityRegistry } from '../../src/p2p/peer-capability.js';
import { PeerSyncSessionTestDriver } from './peer-sync-session-driver.js';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}

// Expose protected state once. All workflow spies use DKGAgent's real signatures.
interface PeerEventState {
  peerCapabilityRegistry: PeerCapabilityRegistry;
  peerSyncSession: PeerSyncSession;
  rfc64BackgroundWorkDispatcherV1: Rfc64BackgroundWorkDispatcherV1;
  lastSyncDisconnectedAt: Map<string, number>;
  log: { warn(ctx: OperationContext, message: string): void };
}

type FixtureConnection = ReturnType<DKGAgent['node']['libp2p']['getConnections']>[number];
type ConnectionOptions = Partial<Pick<FixtureConnection, 'id' | 'limits' | 'status' | 'remotePeer' | 'remoteAddr' | 'direction'>>;

/** libp2p forwards component events to public listeners; public dispatch alone bypasses the manager. */
function connectionEvents(transport: DKGAgent['node']['libp2p']) {
  return (transport as unknown as {
    components: { events: Pick<DKGAgent['node']['libp2p'], 'dispatchEvent'> };
  }).components.events;
}

/** A real EventTarget with the teardown and stream surface libp2p's manager consumes. */
function createFixtureConnection(
  transport: DKGAgent['node']['libp2p'], peer: FixtureConnection['remotePeer'],
  id: string, options: ConnectionOptions,
): FixtureConnection {
  const events = new TypedEventEmitter<{
    close: Event & { local?: boolean; error?: Error };
    remoteCloseWrite: Event;
    idle: Event;
  }>();
  const finish = (error?: Error): void => {
    connection.status = 'closed';
    connection.timeline.close = Date.now();
    events.dispatchEvent(Object.assign(new Event('close'), { local: true, error }));
    connectionEvents(transport).dispatchEvent(new CustomEvent('connection:close', { detail: connection }));
  };
  const connection: FixtureConnection = Object.assign(events, {
    id, remotePeer: peer, remoteAddr: multiaddr('/ip4/127.0.0.1/tcp/1234'),
    direction: 'inbound' as const, status: 'open' as const,
    timeline: { open: Date.now() }, streams: [], direct: options.limits === undefined,
    log: transport.logger.forComponent('test:peer-event-connection'),
    newStream: vi.fn(async (): Promise<never> => { throw new Error('fixture has no remote protocol service'); }),
    close: vi.fn(async (): Promise<void> => finish()),
    abort: vi.fn((error: Error): void => finish(error)),
    ...options,
  });
  return connection;
}

export async function createPeerEventFixture() {
  const chain = new MockChainAdapter();
  const agent = await DKGAgent.create({
    name: 'PeerEventLifecycle', listenHost: '127.0.0.1', chainAdapter: chain,
  });
  await agent.start();
  const state = agent as unknown as PeerEventState;
  const transport = agent.node.libp2p;
  const peer = peerIdFromString('12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M');
  const peerId = peer.toString();
  // peer:update events in this fixture come from a live connection.
  vi.spyOn(transport, 'getPeers').mockReturnValue([peer]);
  const session = new PeerSyncSessionTestDriver(() => state.peerSyncSession);
  let nextConnectionId = 0;
  const connection = (options: ConnectionOptions = {}) =>
    createFixtureConnection(agent.node.libp2p, peer, `fixture-${++nextConnectionId}`, options);
  return {
    agent, chain, peer, peerId, connection,
    dispatcher: state.rfc64BackgroundWorkDispatcherV1,
    get state() {
      return {
        session,
        knownCorePeerIds: state.peerCapabilityRegistry.snapshotCorePeerIds(),
        disconnectTimestamp: (id: string) => state.lastSyncDisconnectedAt.get(id),
        log: state.log,
      };
    },
    dispatchUpdate(protocols: readonly string[] = [PROTOCOL_SYNC]) {
      transport.dispatchEvent(new CustomEvent('peer:update', { detail: { peer: { id: peer, protocols } } }));
    },
    /** Dispatch through the current node lifetime, including its connection manager. */
    openConnection(opened: FixtureConnection = connection()) {
      connectionEvents(agent.node.libp2p).dispatchEvent(new CustomEvent('connection:open', { detail: opened }));
      return opened;
    },
    dispatchClose() {
      transport.dispatchEvent(new CustomEvent('connection:close', {
        detail: {
          remotePeer: peer,
          remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1234' },
          timeline: { open: 0, close: 1 },
        },
      }));
    },
    async close() {
      vi.restoreAllMocks();
      await agent.stop();
    },
  };
}
