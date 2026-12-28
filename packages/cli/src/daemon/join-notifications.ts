// SPDX-License-Identifier: Apache-2.0
import { DKGEvent, type EventBus } from '@origintrail-official/dkg-core';
import type { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { shortId } from './http-utils.js';

interface JoinEvent { contextGraphId: string; agentAddress: string; agentName?: string }

/**
 * Tells the bell and the open pages that an agent asks to join a graph of this node, or that a graph let an
 * agent of this node in or declined it. Register it before the network starts: what waited for this node
 * while it was off arrives in its first second.
 */
export function registerJoinNotifications({ eventBus, dashboard, broadcast, emitNotification }: {
  eventBus: Pick<EventBus, 'on'>;
  dashboard: Pick<DashboardDB, 'insertNotification'>;
  broadcast: (event: string, payload: Record<string, unknown>) => void;
  emitNotification: (event: { contextGraphId: string; type: string }) => void;
}): void {
  const tell = (event: string, type: string, title: string, message: (data: JoinEvent) => string) => {
    eventBus.on(event, (raw) => {
      const { contextGraphId, agentAddress, agentName } = raw as JoinEvent;
      const payload = { contextGraphId, agentAddress, ...(type === 'join_request' ? { agentName } : {}) };
      dashboard.insertNotification({
        ts: Date.now(), type, title, message: message(raw as JoinEvent), source: 'access-control',
        // The bell reads by this column, not by `meta`.
        contextGraphId,
        meta: JSON.stringify(payload),
      });
      broadcast(type, payload);
      emitNotification({ contextGraphId, type });
    });
  };
  tell(DKGEvent.JOIN_REQUEST_RECEIVED, 'join_request', 'Join request received',
    ({ agentName, agentAddress, contextGraphId }) => `${agentName ?? shortId(agentAddress)} wants to join project ${shortId(contextGraphId)}`);
  tell(DKGEvent.JOIN_APPROVED, 'join_approved', 'Join approved',
    ({ contextGraphId }) => `You have been approved to join project ${shortId(contextGraphId)}`);
  tell(DKGEvent.JOIN_REJECTED, 'join_rejected', 'Join request rejected',
    ({ contextGraphId }) => `Your request to join project ${shortId(contextGraphId)} was declined by the curator.`);
}
