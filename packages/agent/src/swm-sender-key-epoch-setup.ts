import type { Logger, OperationContext } from '@origintrail-official/dkg-core';
import { withKeyedLocks, type WorkspaceAgentRecipient } from '@origintrail-official/dkg-publisher';
import type { AgentKeyRecord } from './agent-keystore.js';
import type { LocalSwmSenderKeySendState } from './dkg-agent-types.js';
import { swmSenderStateKey } from './dkg-agent-swm-state.js';

type EpochScope = { contextGraphId: string; subGraphName?: string; senderAgentAddress: string };
export interface SwmSenderKeyEpochRequest {
  contextGraphId: string;
  subGraphName?: string;
  sender: AgentKeyRecord & { privateKey: string };
  recipients: readonly WorkspaceAgentRecipient[];
  membershipHash: string;
  recipientRouteHash: string;
  ctx: OperationContext;
  /** Shares consume indexed chain keys; a publication only needs the epoch's chain key. */
  purpose: 'share' | 'publication';
  logPrefix?: string;
}
interface EpochSetupPorts {
  locks: Map<string, Promise<void>>;
  states: Map<string, LocalSwmSenderKeySendState>;
  log: Pick<Logger, 'info' | 'warn'>;
  prune(scope: EpochScope): number;
  create(request: SwmSenderKeyEpochRequest): Promise<LocalSwmSenderKeySendState>;
  save(): Promise<void>;
  drain(recipients: readonly WorkspaceAgentRecipient[], ctx: OperationContext, scope: EpochScope & { epochId: string }): Promise<number>;
}

/** Own the setup turn through installation/persistence; payload encryption and authority revalidation stay outside. */
export async function acquireSwmSenderKeyEpoch(ports: EpochSetupPorts, request: SwmSenderKeyEpochRequest): Promise<LocalSwmSenderKeySendState> {
  const { contextGraphId, subGraphName, sender, membershipHash, recipientRouteHash, recipients, ctx } = request;
  const senderAddress = sender.agentAddress;
  const stateKey = swmSenderStateKey(contextGraphId, subGraphName, senderAddress);
  const scope = { contextGraphId, subGraphName, senderAgentAddress: senderAddress };
  return withKeyedLocks(ports.locks, [`swm-sender-key-setup\0${stateKey}`], async () => {
    const state = ports.states.get(stateKey);
    if (state && state.membershipHash === membershipHash && state.recipientRouteHash === recipientRouteHash
      && (request.purpose === 'publication' || state.chainKeyMatchesIndex === true)) {
      await ports.drain(recipients, ctx, { ...scope, senderAgentAddress: state.senderAgentAddress, epochId: state.epochId });
      return state;
    }
    const reason = !state ? 'no persisted state'
      : state.membershipHash !== membershipHash ? `membership changed (was=${state.membershipHash} now=${membershipHash})`
      : state.recipientRouteHash !== recipientRouteHash ? `recipient routes changed (was=${state.recipientRouteHash ?? 'legacy-untracked'} now=${recipientRouteHash})`
      : 'legacy unaligned message chain';
    if (request.purpose === 'publication') ports.log.info(ctx,
      `${request.logPrefix}: bootstrapping/rotating swm-sender-key epoch for curated CG ${contextGraphId} `
      + `(sender=${senderAddress}, recipients=${recipients.length}, reason=${reason})`);
    const pruned = ports.prune(scope);
    if (pruned > 0) {
      ports.log.warn(ctx, `${request.logPrefix ?? 'SWM sender-key epoch rotation'}: pruned ${pruned} stale pending setup package(s) `
        + `for context graph "${contextGraphId}${subGraphName ? `/${subGraphName}` : ''}" sender ${senderAddress}`);
      await ports.save();
    }
    const created = await ports.create(request);
    ports.states.set(stateKey, created);
    await ports.save();
    return created;
  });
}
