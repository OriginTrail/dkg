import type { SubscriptionRecoveryCoordinator, SubscriptionRecoveryAttempt } from './subscription-recovery-owner.js';
import { sameDurableSubscriptionIntent } from './context-graph-subscription-policy.js';
// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphReadAuthorityDecision } from './context-graph-read-authority.js';
import { SubscriptionActivationCapacityError } from './context-graph-subscription-activation-capacity.js';
import { contextGraphDormancyAfterAuthority, type ContextGraphDormancyReason } from './context-graph-subscription-dormancy.js';
import type { ContextGraphSub, ContextGraphSubscriptionRecord } from './dkg-agent-types.js';

export type SubscriptionRecoveryOutcome =
  | { kind: 'activated' }
  | { kind: 'unavailable'; authority: Exclude<ContextGraphReadAuthorityDecision, { outcome: 'allowed' }> }
  | { kind: 'activation-failed'; error: unknown }
  | { kind: 'again' }
  | { kind: 'done' };

/** Row policy is shared by the periodic and startup-name-binding schedulers. */
export interface SubscriptionRecoveryRowPorts {
  dormancy(id: string): ContextGraphDormancyReason | undefined;
  revision(id: string): number;
  subscription(id: string): ContextGraphSub | undefined;
  load(id: string): Promise<ContextGraphSubscriptionRecord | null>;
  resolveAuthority(row: ContextGraphSubscriptionRecord, signal: AbortSignal): Promise<ContextGraphReadAuthorityDecision>;
  clear(id: string, revoked?: boolean): void;
  refused(id: string, authority: Refusal): RefusalOutcome;
  canActivate?(): boolean;
  capped(id: string): void;
  /** The activation owner atomically checks/reserves capacity before asynchronous preparation. */
  activate(row: ContextGraphSubscriptionRecord, onChainId: string | undefined,
    isCurrent: () => boolean): Promise<void>;
}

/** Coordination belongs to schedulers, outside the row transaction. */
export interface SubscriptionRecoverySchedulingPorts extends Omit<SubscriptionRecoveryRowPorts, 'refused'> {
  retire(id: string, reason: ContextGraphDormancyReason): void;
  readonly recovery: SubscriptionRecoveryCoordinator;
  isCurrent(): boolean;
}

type Refusal = Exclude<ContextGraphReadAuthorityDecision, { outcome: 'allowed' }>;
type RefusalOutcome = Extract<SubscriptionRecoveryOutcome, { kind: 'unavailable' | 'done' }>;

/** Demand and retry schedulers keep transient failures in their existing queue. */
export function retainUnavailable(ports: SubscriptionRecoverySchedulingPorts): SubscriptionRecoveryRowPorts['refused'] {
  return (id, authority) => {
    const reason = contextGraphDormancyAfterAuthority(authority);
    if (reason === 'authorityUnavailable') return { kind: 'unavailable', authority };
    ports.retire(id, reason);
    return { kind: 'done' };
  };
}

function hasIntent(row: ContextGraphSubscriptionRecord | null): row is ContextGraphSubscriptionRecord {
  return row !== null && (row.subscribed || row.coreHosted === true);
}

/** The scheduler supplies its complete attempt lifetime through transaction retirement. */
export async function recoverPersistedSubscriptionRow(
  id: string, ports: SubscriptionRecoveryRowPorts, attempt: SubscriptionRecoveryAttempt,
  options: { snapshot?: { row: ContextGraphSubscriptionRecord | null; revision: number };
    reason?: ContextGraphDormancyReason; verifiedOnChainId?: string } = {},
): Promise<SubscriptionRecoveryOutcome> {
  const signal = attempt.signal;
  const { snapshot, reason = 'authorityUnavailable', verifiedOnChainId } = options;
  const current = () => attempt.isCurrent() && ports.dormancy(id) === reason;
  if (!current()) return { kind: 'done' };
  const revision = snapshot?.revision ?? ports.revision(id);
  const row = snapshot ? snapshot.row : await ports.load(id);
  if (!current()) return { kind: 'done' };
  if (!hasIntent(row)) { ports.clear(id, row !== null); return { kind: 'done' }; }
  if (verifiedOnChainId !== undefined && row.onChainId !== undefined && row.onChainId !== verifiedOnChainId) return { kind: 'done' };
  const bound = verifiedOnChainId === undefined || row.onChainId !== undefined ? row : { ...row, onChainId: verifiedOnChainId };
  const authority = await ports.resolveAuthority(bound, signal);
  if (!current()) return { kind: 'done' };
  const fresh = await ports.load(id);
  if (!current()) return { kind: 'done' };
  if (!hasIntent(fresh)) { ports.clear(id, fresh !== null); return { kind: 'done' }; }
  if (ports.revision(id) !== revision || !sameDurableSubscriptionIntent(row, fresh)) return { kind: 'again' };
  // Another activation may own a provisional row. Its owner alone commits or rolls it back.
  const live = ports.subscription(id);
  if (live?.subscribed || live?.coreHosted) return { kind: 'again' };
  if (authority.outcome !== 'allowed') return ports.refused(id, authority);
  if (ports.canActivate && !ports.canActivate()) return { kind: 'again' };
  const valid = () => current() && ports.revision(id) === revision;
  try {
    await ports.activate(fresh, authority.onChainId?.toString() ?? bound.onChainId, valid);
  } catch (error) {
    if (!current()) return { kind: 'done' };
    if (error instanceof SubscriptionActivationCapacityError) { ports.capped(id); return { kind: 'done' }; }
    return { kind: 'activation-failed', error };
  }
  return { kind: 'activated' };
}
