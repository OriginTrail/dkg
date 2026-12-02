// The calls to routes the node does not have yet. Each is built from its
// entry in pending-routes.ts, so the list there is every such route; on the
// fixture node they answer, on a node without them they meet a 404, which
// reads as MarketplaceAbsent. Writes among them are only simulated in this
// build: the client sends them to the fixture node alone (fixture-mode.ts).
import { nodeCall } from './client.js';
import { PENDING_ROUTES, pendingPath, type PendingRouteId } from './pending-routes.js';
import type {
  AddServiceRequest, AlertsAnswer, BackendCheck, Earnings, LandingPage, LandingSettings, MarketplaceStatus, PaySchedule,
  PlanChangeAnswer, PlanChangeRequest, Readiness, SellableAnswer, SellerService, SellerServicesAnswer, ServicePriceRequest,
  SettingsRequest, StatementsAnswer, TestCallRequest, TestCallResult, WalletAccountsAnswer, WalletGrantAnswer, WalletGrantRequest, WalletsAnswer,
  GrantsAnswer, SellersAnswer, AgentsAnswer,
} from './pending-types.js';
import type { Key } from './types.js';

function pending<T>(id: PendingRouteId, params: Record<string, string | number> = {}, body?: unknown): Promise<T> {
  return nodeCall<T>(PENDING_ROUTES[id].method, pendingPath(id, params), body);
}

export const pendingApi = {
  status: () => pending<MarketplaceStatus>('status'),
  saveSettings: (settings: SettingsRequest) => pending<MarketplaceStatus>('settings', {}, settings),
  alerts: () => pending<AlertsAnswer>('alerts'),
  readiness: () => pending<Readiness>('readiness'),
  sellable: () => pending<SellableAnswer>('sellable'),
  testService: (request: TestCallRequest) => pending<TestCallResult>('serviceTest', {}, request),
  services: () => pending<SellerServicesAnswer>('services'),
  addService: (request: AddServiceRequest) => pending<SellerService>('serviceAdd', {}, request),
  setPrice: (serviceId: string, request: ServicePriceRequest) => pending<SellerService>('servicePrice', { serviceId }, request),
  editService: (serviceId: string, changes: Partial<Pick<SellerService, 'tools' | 'capacity' | 'timeoutMs' | 'maxRows' | 'maxResultBytes'>> & { baseUrl?: string }) =>
    pending<SellerService>('serviceEdit', { serviceId }, changes),
  pauseService: (serviceId: string) => pending<SellerService>('servicePause', { serviceId }, {}),
  resumeService: (serviceId: string) => pending<SellerService>('serviceResume', { serviceId }, {}),
  withdrawService: (serviceId: string) => pending<SellerService>('serviceWithdraw', { serviceId }, {}),
  publishService: (serviceId: string) => pending<SellerService>('servicePublish', { serviceId }, {}),
  checkService: (serviceId: string) => pending<BackendCheck>('serviceCheck', { serviceId }, {}),
  schedule: () => pending<PaySchedule>('planSchedule'),
  /** A plan from `fromEpoch` on; the running epoch changes only when `addNow` names it. */
  changePlan: (change: PlanChangeRequest) => pending<PlanChangeAnswer>('planChanges', {}, change),
  landing: () => pending<LandingPage>('landing'),
  saveLanding: (settings: LandingSettings) => pending<LandingPage>('landingSettings', {}, settings),
  wallets: () => pending<WalletsAnswer>('wallets'),
  earnings: () => pending<Earnings>('earnings'),
  grants: () => pending<GrantsAnswer>('grants'),
  walletAccounts: (owner: string) => pending<WalletAccountsAnswer>('walletAccounts', { owner }),
  walletGrant: (accountId: string, request: WalletGrantRequest) => pending<WalletGrantAnswer>('walletGrant', { accountId }, request),
  statements: () => pending<StatementsAnswer>('statements'),
  sellers: () => pending<SellersAnswer>('sellers'),
  agents: () => pending<AgentsAnswer>('agents'),
  renewKey: (keyId: string, renewsWithPlan: boolean) => pending<Key>('keyRenew', { keyId }, { renewsWithPlan }),
};
