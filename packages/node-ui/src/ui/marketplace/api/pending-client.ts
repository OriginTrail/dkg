// The calls to routes the node does not have yet. Each is built from its
// entry in pending-routes.ts, so the list there is every such route; on the
// fixture node they answer, on a node without them they meet a 404, which
// reads as MarketplaceAbsent. Writes among them are only simulated in this
// build: the client sends them to the fixture node alone (fixture-mode.ts).
import { nodeCall } from './client.js';
import { PENDING_ROUTES, pendingPath, type PendingRouteId } from './pending-routes.js';
import type {
  AlertsAnswer, BackendCheck, Earnings, MarketplaceStatus, PaySchedule, PlanChangeAnswer, PlanChangeRequest, SettingsRequest,
} from './pending-types.js';

function pending<T>(id: PendingRouteId, params: Record<string, string | number> = {}, body?: unknown, query = ''): Promise<T> {
  return nodeCall<T>(PENDING_ROUTES[id].method, `${pendingPath(id, params)}${query}`, body);
}

export const pendingApi = {
  status: () => pending<MarketplaceStatus>('status'),
  saveSettings: (settings: SettingsRequest) => pending<MarketplaceStatus>('settings', {}, settings),
  alerts: () => pending<AlertsAnswer>('alerts'),
  checkService: (serviceId: string) => pending<BackendCheck>('serviceCheck', { serviceId }, {}),
  schedule: () => pending<PaySchedule>('planSchedule'),
  /** A plan from `fromEpoch` on; the running epoch changes only when `addNow` names it. */
  changePlan: (change: PlanChangeRequest) => pending<PlanChangeAnswer>('planChanges', {}, change),
  earnings: () => pending<Earnings>('earnings'),
};
