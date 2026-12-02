// The answers of the routes the node does not have yet (pending-routes.ts),
// in the node's own conventions: amounts are decimal strings of wei, each
// with a `…Trac` sibling in whole tokens (`…Ether` for ETH); times are chain
// seconds. The fixture node answers them; a node will once they are built.
import type { Fx, Plan, PlanRequest, ServiceRequest, Source } from './types.js';

export type NodeRole = 'core' | 'edge';

/** `GET /status`: what every page's epoch clock reads, and what Overview says of the node. Answers while the marketplace is off. */
export interface MarketplaceStatus {
  /** Buying: the marketplace is on. */
  buying: boolean;
  selling: boolean;
  role: NodeRole;
  epoch: number;
  startsAt: number;
  endsAt: number;
  epochSeconds: number;
  chain: { chainId: number; name: string };
  buyerWallet: string | null;
  /** The node's identity on chain: what it sells as. */
  identityId: number | null;
  /** The Marketplace graph, where offers are published, and whether it admitted this node. */
  graph: { id: string; admitted: boolean } | null;
  fx: Fx;
}

/** `PUT /settings`: the marketplace settings in the node config. Only what is named changes. */
export interface SettingsRequest { buying?: boolean; selling?: boolean; tracUsd?: number | null }

export type AlertKind = 'budget-ceiling' | 'offer-unlisted' | 'backend-down' | 'renewal-refused' | 'receipts-at-risk' | 'wallet-low';

/** One thing that needs the operator: raised once per epoch, with its cause. The words are the page's, by kind. */
export interface Alert {
  id: string;
  kind: AlertKind;
  tone: 'warning' | 'danger';
  epoch: number;
  raisedAt: number;
  /** The service it is about, if any. */
  serviceId?: string;
  /** The values its words name: an amount, a time, a count. */
  facts: Record<string, string | number>;
}

export interface AlertsAnswer { epoch: number; alerts: Alert[] }

/** What a backend check found: answering or not, when it was checked, and when the backend last answered. */
export interface BackendCheck { serviceId: string; state: 'up' | 'down'; checkedAt: number; lastAnsweredAt: number | null }

/** One step of what the renewal job will pay: an epoch, or a run of them. */
export interface PayStep {
  fromEpoch: number;
  /** The last epoch of the run; null for "after", which is open. */
  toEpoch: number | null;
  /** Paid already; scheduled to be paid when the epoch starts; refused as things stand; or nothing funded. */
  state: 'paid' | 'scheduled' | 'refused' | 'none';
  /** When the first of these epochs starts. */
  at: number;
  /** What each epoch costs, and what the run costs in all. */
  each?: string;
  eachTrac?: string;
  total?: string;
  totalTrac?: string;
  budgets?: number;
  source?: Source;
  /** The refusal the node would meet, as a code. */
  refusal?: string;
}

/** `GET /plan/schedule`: every payment the renewal job will make, and the epoch after which it stops. */
export interface PaySchedule {
  epoch: number;
  renew: boolean;
  renewUntilEpoch: number | null;
  steps: PayStep[];
  /** What the plan's source holds now, to set against the steps. */
  sourceHolds: { trac: string; tracTrac: string } | null;
}

/**
 * `POST /plan/changes`: a plan from an epoch on, never the running one, and,
 * only when asked, what to add to the running epoch now. The node pays
 * nothing for the running epoch unless `addNow` names it.
 */
export interface PlanChangeRequest {
  plan: PlanRequest;
  fromEpoch: number;
  addNow?: { epoch: number; services: ServiceRequest[] };
}

export interface PlanChangeAnswer {
  plan: Plan;
  fromEpoch: number;
  schedule: PaySchedule;
  /** What was added to the running epoch, when asked. */
  addedNow?: { epoch: number; txHash: string; cost: string; costTrac: string };
}

/** `GET /seller/earnings`: how this node is paid, this epoch (an estimate until it ends) and the epochs before. */
export interface Earnings {
  epoch: number;
  endsAt: number;
  served: { calls: number; value: string; valueTrac: string };
  landed: { receipts: number; value: string; valueTrac: string };
  counted: { value: string; valueTrac: string };
  /** What buyers funded the epoch's pool with so far. */
  pool: { value: string; valueTrac: string };
  share: {
    /** This node's part of the value counted across the network. */
    byValueBps: number;
    /** The same, weighted by stake. */
    byStakeBps: number;
    /** The share the reward uses: the two blended by the network's weights. */
    blendedBps: number;
    valueWeightBps: number;
    counted: string;
    countedTrac: string;
    networkCounted: string;
    networkCountedTrac: string;
    stake: string;
    stakeTrac: string;
    averageStake: string;
    averageStakeTrac: string;
  };
  /** The estimated reward, gross, and its split. */
  reward: { value: string; valueTrac: string };
  operatorFeeBps: number;
  operator: { value: string; valueTrac: string };
  delegators: { value: string; valueTrac: string };
  /** Receipts served this epoch that have not landed. */
  waiting: { receipts: number; value: string; valueTrac: string };
  ended: Array<{
    epoch: number;
    pool: string; poolTrac: string;
    landed: string; landedTrac: string;
    shareBps: number;
    reward: string; rewardTrac: string;
    operatorFee: string; operatorFeeTrac: string;
    gas: string; gasEther: string;
  }>;
  costs: {
    landing: { batches: number; gas: string; gasEther: string };
    offers: { extended: number; trac: string; tracTrac: string };
  };
}
