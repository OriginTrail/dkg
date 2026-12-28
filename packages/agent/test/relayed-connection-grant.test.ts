import { describe, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';
import {
  SHARE_DELIVERY_MIN_RELAYED_BYTES,
  SHARE_DELIVERY_MIN_RELAYED_SECONDS,
  connectionCarriesShareDelivery,
} from '../src/swm/relayed-connection-allowance.js';
import { syncOpenedPeerConnection } from '../src/sync/peer-connection.js';
import { PeerSyncSession } from '../src/sync/peer-sync-session.js';
import { PEER_B, SELF, SHARE_PROTOCOL, agentWith } from './_helpers/swm-share-fanout-agent.js';

// Two Edges that reach each other through a relay share one allowance of 256 MiB
// on that connection. A large sync can use up nearly all of it and stop, and the
// connection stays open with the rest. Shares into a sub-graph then stayed away
// from that peer until the connection ended, in both directions.

const MIB = 1024n * 1024n;

/** A relayed connection to PEER_B whose allowance counts down, as libp2p reports it. */
function circuit(granted: { bytes: bigint; seconds: number }) {
  const left = { ...granted };
  const limits = { get bytes() { return left.bytes; }, get seconds() { return left.seconds; } };
  const connection = {
    id: 'circuit', status: 'open' as const, direction: 'inbound' as const, limits,
    remotePeer: { toString: () => PEER_B },
  };
  return { connection, left };
}

/** The agent's handling of a connection that has just opened. */
async function open(connection: ReturnType<typeof circuit>['connection'], redundant = false): Promise<void> {
  const session = new PeerSyncSession({
    createJob: () => { throw new Error('no sync in this test'); },
    onInternalError: () => undefined,
  });
  await syncOpenedPeerConnection({
    ports: {
      localPeerId: SELF,
      isRedundantConnection: () => redundant,
      prepareCatalogReplay: () => null,
      ensureAdmitted: async () => false,
      enrichPeerStore: async () => undefined,
      drainPendingSenderKey: async () => 0,
      queueSync: () => false,
    },
    session,
    ctx: createOperationContext('connect'),
    log: { info: vi.fn(), warn: vi.fn() },
  }, connection);
  session.close();
}

/** An agent whose only recipient is PEER_B, a follower on `connection`. */
async function sharingOver(connection: object) {
  const target = await agentWith({ subscribers: [], followers: [PEER_B] });
  Object.defineProperty(target.host.node, 'libp2p', {
    value: {
      getConnections: () => [connection],
      getPeers: () => [{ toString: () => PEER_B }],
      peerStore: { get: async () => ({ protocols: [SHARE_PROTOCOL], addresses: [] }) },
    },
    configurable: true,
  });
  target.host.isPeerDialable = (peerId) => SwmSubstrateMethods.prototype.isPeerDialable.call(target.agent, peerId);
  return target;
}

describe('a relayed connection whose large allowance is nearly used up', () => {
  it('still carries a share into a sub-graph after a large sync', async () => {
    const { connection, left } = circuit({ bytes: 256n * MIB, seconds: 1_800_000 });
    const { share } = await sharingOver(connection);
    expect(await share('reports')).toEqual([PEER_B]);
    left.bytes = 15n * MIB;
    expect(await share('reports')).toEqual([PEER_B]);
  });

  it.each([false, true])('carries the first share when the sync came before it (second connection: %s)', async (redundant) => {
    const { connection, left } = circuit({ bytes: 256n * MIB, seconds: 1_800_000 });
    await open(connection, redundant);
    left.bytes = 1n * MIB;
    const { share } = await sharingOver(connection);
    expect(await share('reports')).toEqual([PEER_B]);
  });

  it('counts to its end when the relay reports real seconds', async () => {
    const { connection, left } = circuit({ bytes: 256n * MIB, seconds: 30 * 60 });
    await open(connection);
    left.seconds = SHARE_DELIVERY_MIN_RELAYED_SECONDS - 1;
    expect(connectionCarriesShareDelivery(connection.limits)).toBe(true);
  });
});

describe('a relayed connection with a small allowance', () => {
  it('carries no share, from its opening on', async () => {
    const { connection } = circuit({ bytes: 128n * 1024n, seconds: 120_000 });
    await open(connection);
    const { share } = await sharingOver(connection);
    expect(await share('reports')).toEqual([]);
  });

  it('does not profit from a large grant of another connection', async () => {
    const large = circuit({ bytes: 256n * MIB, seconds: 1_800_000 });
    const small = circuit({ bytes: SHARE_DELIVERY_MIN_RELAYED_BYTES - 1n, seconds: 1_800_000 });
    await open(large.connection);
    await open(small.connection);
    expect(connectionCarriesShareDelivery(small.connection.limits)).toBe(false);
  });
});
