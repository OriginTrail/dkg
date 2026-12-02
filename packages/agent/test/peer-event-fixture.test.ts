// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_SYNC } from '@origintrail-official/dkg-core';
import { createPeerEventFixture } from './_helpers/peer-event-lifecycle.js';

describe('peer-event fixture connection ownership', () => {
  it('uses the real connection manager and closes its connections across a node restart', async () => {
    const f = await createPeerEventFixture();
    try {
      for (let lifetime = 0; lifetime < 2; lifetime += 1) {
        if (lifetime > 0) await f.agent.start();
        vi.spyOn(f.agent.networkAdmissionCoordinator, 'ensureAdmitted').mockResolvedValue(false);
        const transport = f.agent.node.libp2p;
        const connected = vi.fn();
        transport.addEventListener('peer:connect', connected);
        const connection = f.openConnection();
        expect(transport.getConnections(f.peer), `lifetime ${lifetime}`).toContain(connection);
        expect(connected).toHaveBeenCalledOnce();
        expect(connected.mock.calls[0][0].detail).toBe(f.peer);
        await expect(connection.newStream(PROTOCOL_SYNC)).rejects.toThrow('fixture has no remote protocol service');

        await f.agent.stop();

        expect(connection.status).toBe('closed');
        expect(connection.close).toHaveBeenCalled();
        expect(connection.abort).not.toHaveBeenCalled();
        expect(transport.getConnections(f.peer)).toEqual([]);
      }
    } finally { await f.close(); }
  });

  it('emits an abort close event and removes the connection from the manager', async () => {
    const f = await createPeerEventFixture();
    try {
      vi.spyOn(f.agent.networkAdmissionCoordinator, 'ensureAdmitted').mockResolvedValue(false);
      const connection = f.openConnection();
      const closed = vi.fn();
      connection.addEventListener('close', closed);
      const error = new Error('test connection failure');
      connection.abort(error);
      expect(connection.status).toBe('closed');
      expect(closed).toHaveBeenCalledOnce();
      expect(closed.mock.calls[0][0]).toMatchObject({ local: true, error });
      expect(f.agent.node.libp2p.getConnections(f.peer)).toEqual([]);
    } finally { await f.close(); }
  });
});
