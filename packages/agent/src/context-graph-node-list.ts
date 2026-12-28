// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import type { WorkspaceAgentRecipient } from '@origintrail-official/dkg-publisher';
import { SwmSenderKeySetupRejectionError } from './dkg-agent-types.js';

export const CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE = 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE';

/**
 * A share into a private graph with a list of node ids, while members of the
 * graph have no node on that list. A share goes to every member, so it waits
 * until the owner has invited a node of each one named here.
 */
export class ContextGraphNodeListIncompleteError extends Error {
  readonly code = CONTEXT_GRAPH_NODE_LIST_INCOMPLETE_CODE;
  readonly contextGraphId: string;
  /** Every member without a listed node, in checksum form. */
  readonly agentAddresses: readonly string[];

  constructor(input: {
    readonly contextGraphId: string;
    /** How the message names the graph and one of its members. */
    readonly graph: string;
    readonly member: string;
    readonly agentAddresses: readonly string[];
    readonly cause?: unknown;
  }) {
    const agents = input.agentAddresses.map((address) => ethers.getAddress(address));
    const one = agents.length === 1;
    super(
      `${input.graph} "${input.contextGraphId}" requires encrypted SWM gossip but `
      + (one ? `${input.member} ${agents[0]}` : `each of the ${input.member}s ${agents.join(', ')}`)
      + ' has no recipient key advertised by a peer in the context graph allowlist.'
      + ` The owner of the context graph adds ${one ? 'the node of this member' : 'a node of each of these members'}`
      + ' with an invitation by node id (POST /api/context-graph/invite with contextGraphId and peerId).'
      + ' After it, each member that has already joined sends its join request again (dkg context-graph request-join),'
      + ' which needs no approval: its node takes the new list over then. After that, share again.',
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = 'ContextGraphNodeListIncompleteError';
    this.contextGraphId = input.contextGraphId;
    this.agentAddresses = agents;
  }
}

/** The recipients on listed nodes, and the members that have none there. */
export function splitByNodeList<T extends Pick<WorkspaceAgentRecipient, 'agentAddress' | 'peerId'>>(
  recipients: readonly T[],
  allowedPeers: readonly string[],
): { readonly listed: T[]; readonly unlistedAgents: string[] } {
  const allowed = new Set(allowedPeers);
  const listed = recipients.filter(({ peerId }) => peerId !== undefined && allowed.has(peerId));
  const agentsWithNode = new Set(listed.map(({ agentAddress }) => agentAddress.toLowerCase()));
  const unlistedAgents = new Set(
    recipients.map(({ agentAddress }) => agentAddress.toLowerCase()).filter((agent) => !agentsWithNode.has(agent)),
  );
  return { listed, unlistedAgents: [...unlistedAgents] };
}

type SetupOutcome = { readonly kind: 'success' } | { readonly kind: 'failure'; readonly error: Error };

const refusedByGate = (outcome: SetupOutcome): boolean => outcome.kind === 'failure'
  && outcome.error instanceof SwmSenderKeySetupRejectionError
  && (outcome.error.reasonCode === 'recipient-not-allowed' || outcome.error.reasonCode === 'sender-not-allowed');

/**
 * The outcomes of a Sender Key setup, one for each recipient.
 *
 * In a graph that is not registered on the chain, a member's own node checks
 * the list. When it refuses the setup and the list this node holds has no node
 * of that member either, the share cannot go through, and it ends here with the
 * members without a listed node: the setups still on their way are not awaited.
 * A member whose node is offline, or takes the setup, refuses nothing.
 */
export async function settleSetupsUnlessNodeListRefuses<T extends SetupOutcome>(input: {
  readonly contextGraphId: string;
  /** With the node that serves each one, as far as it is known. */
  readonly recipients: readonly Pick<WorkspaceAgentRecipient, 'agentAddress' | 'peerId'>[];
  /** One for each recipient, in the same order. */
  readonly setups: readonly Promise<T>[];
  /** Read only once a node has refused. */
  readonly readAllowedPeers: () => Promise<readonly string[] | null>;
}): Promise<PromiseSettledResult<T>[]> {
  let unlisted: Promise<readonly string[]> | undefined;
  const readUnlisted = (): Promise<readonly string[]> => unlisted ??= input.readAllowedPeers().then(
    (allowedPeers) => (allowedPeers === null ? [] : splitByNodeList(input.recipients, allowedPeers).unlistedAgents),
    // Without the list this node cannot name anybody: the refusal is reported as it came.
    () => [],
  );
  const setupsByAgent = new Map<string, Promise<T>[]>();
  input.recipients.forEach(({ agentAddress }, index) => {
    const agent = agentAddress.toLowerCase();
    setupsByAgent.set(agent, [...(setupsByAgent.get(agent) ?? []), input.setups[index]!]);
  });
  await Promise.all([...setupsByAgent].map(async ([agent, setups]) => {
    const outcomes = await Promise.allSettled(setups);
    const settled = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
    if (settled.some(({ kind }) => kind === 'success')) return;
    const refusal = settled.find(refusedByGate);
    if (refusal === undefined) return;
    const agentAddresses = await readUnlisted();
    if (!agentAddresses.includes(agent)) return;
    throw new ContextGraphNodeListIncompleteError({
      contextGraphId: input.contextGraphId, graph: 'Context graph', member: 'DKG agent', agentAddresses,
      cause: refusal.kind === 'failure' ? refusal.error : undefined,
    });
  }));
  return Promise.allSettled(input.setups);
}
