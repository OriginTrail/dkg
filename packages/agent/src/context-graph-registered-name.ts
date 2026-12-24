// SPDX-License-Identifier: Apache-2.0
/**
 * What the chain says about a context graph's name before it is registered.
 *
 * The contract accepts the same name again, for the full price. The graph then
 * has two numbers, which cannot be undone, and no node can tell from the name
 * which one is meant. So a registration is sent only for a name that is not on
 * chain. When this owner registered it already, for example from another node,
 * that number is used instead.
 *
 * Two nodes that register within the same few seconds can still both find the
 * name free: only the contract could refuse the second one.
 */
import { hostOnlyRpcText, isContextGraphNameHashAmbiguous, type ChainAdapter, type ContextGraphLiveAuthority, type ContextGraphStorageEntry } from '@origintrail-official/dkg-chain';
import { deriveCuratorDidFromCgId } from '@origintrail-official/dkg-core';
import { runBoundedOperation } from './bounded-operation.js';
import { CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS, LOCAL_ACCESS_CURATED } from './dkg-agent-constants.js';
import {
  createContextGraphAuthorityError, type ContextGraphAuthorityUnavailableError,
} from './internal/context-graph-authority/context-graph-authority.js';

type NameLookupChain = Pick<ChainAdapter,
  'resolveContextGraphIdByNameHash' | 'resolveContextGraphIdsByNameHashes' | 'readContextGraphStorageRange'
  | 'getContextGraphLiveAuthority'>;

/** The graph this node wants to register, and who may own its registration. */
export interface ContextGraphNameClaim {
  readonly contextGraphId: string;
  /** The name as the registration commits it. */
  readonly nameHash: string;
  /** The curator of the graph on this node. */
  readonly curator: string;
  /** The wallet that signs this node's registrations. Other nodes and curators may use it too. */
  readonly wallet: string | undefined;
  /** Every curator that the metadata on this node names, also synced metadata. */
  readonly namedCurators: () => Promise<readonly string[]>;
  readonly accessPolicy: number;
  /** The agents this node gives the content of a private graph to. */
  readonly localMembers: () => Promise<readonly string[]>;
  /** How long the read of a registration that was found may take. */
  readonly timeoutMs: number;
}

/**
 * The chain gave no answer, so nothing was sent and the same call can be
 * repeated. The shared retryable code makes both publish lanes try again too.
 */
function registrationLookupError(contextGraphId: string, cause: unknown): ContextGraphAuthorityUnavailableError {
  return Object.assign(createContextGraphAuthorityError(
    `Could not check on chain whether context graph "${contextGraphId}" is registered, so nothing was sent. ` +
    `Try again in a moment. Reason: ${hostOnlyRpcText(cause instanceof Error ? cause.message : String(cause))}`,
    { reason: 'chain-name-binding-unavailable' },
  ), { cause });
}

/**
 * The name is on chain, but this node can't use that registration. The message
 * avoids the phrase "already registered", which clients read as success.
 */
export class ContextGraphNameTakenError extends Error {
  readonly code = 'CONTEXT_GRAPH_NAME_TAKEN';

  constructor(contextGraphId: string, reason: string, advice = ' Create the graph under another id.') {
    super(`Context graph "${contextGraphId}" was not registered and nothing was sent: ${reason}${advice}`);
    this.name = 'ContextGraphNameTakenError';
  }
}

/** False for an adapter without a name lookup, whose registrations go out unchecked. */
export function looksUpContextGraphNames(chain: NameLookupChain): boolean {
  return typeof chain.resolveContextGraphIdsByNameHashes === 'function'
    || typeof chain.resolveContextGraphIdByNameHash === 'function';
}

/**
 * The number the chain has for a name now, or `null` for a name that is not on
 * chain or an adapter without a name lookup. The batch lookup is preferred: the
 * one for a single name may repeat a "not on chain" up to 30 seconds old.
 */
async function lookUpContextGraphName(
  chain: NameLookupChain,
  nameHash: string,
  signal: AbortSignal,
): Promise<bigint | null> {
  if (typeof chain.resolveContextGraphIdsByNameHashes === 'function') {
    const onChainId = (await chain.resolveContextGraphIdsByNameHashes([nameHash], { signal })).get(nameHash);
    if (onChainId === undefined) throw new Error('the lookup left the name out of its answer');
    return onChainId;
  }
  return await chain.resolveContextGraphIdByNameHash?.(nameHash, { signal }) ?? null;
}

/**
 * The entry of this owner's own registration of the name, or `null` when the
 * name is free. Anything else throws. The lookup has the longer limit of other
 * name lookups: on a chain without Multicall3 it takes many requests.
 */
export async function findOwnContextGraphRegistration(
  chain: NameLookupChain,
  claim: ContextGraphNameClaim,
  lookupTimeoutMs = CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS,
): Promise<ContextGraphStorageEntry | null> {
  let onChainId: bigint | null;
  try {
    onChainId = await runBoundedOperation(
      (signal) => lookUpContextGraphName(chain, claim.nameHash, signal),
      { label: 'the name lookup', timeoutMs: lookupTimeoutMs },
    );
  } catch (error) {
    if (isContextGraphNameHashAmbiguous(error)) {
      throw new ContextGraphNameTakenError(
        claim.contextGraphId,
        'its name has more than one number on chain, and the name does not tell which one to use.',
      );
    }
    throw registrationLookupError(claim.contextGraphId, error);
  }
  return onChainId === null ? null : readOwnContextGraphRegistration(chain, claim, onChainId);
}

/**
 * The entry of `onChainId`, once it is this owner's live registration with the
 * graph's access policy and, for a private graph, with its participants.
 */
export async function readOwnContextGraphRegistration(
  chain: NameLookupChain,
  claim: ContextGraphNameClaim,
  onChainId: bigint,
): Promise<ContextGraphStorageEntry> {
  const { contextGraphId, accessPolicy } = claim;
  const ownerUnreadable = () => new ContextGraphNameTakenError(
    contextGraphId,
    `its name is on chain as ${onChainId}, and this chain adapter cannot read who owns that registration.`,
  );
  if (typeof chain.readContextGraphStorageRange !== 'function' || typeof chain.getContextGraphLiveAuthority !== 'function') {
    throw ownerUnreadable();
  }
  let entry: ContextGraphStorageEntry;
  let latest: ContextGraphLiveAuthority;
  try {
    [entry, latest] = await runBoundedOperation(async (signal) => {
      const range = await chain.readContextGraphStorageRange!({ fromId: onChainId, maxIds: 1, signal });
      const settled = range.entries.find((candidate) => candidate.contextGraphId === onChainId.toString());
      if (settled === undefined) {
        throw new Error(`its registration ${onChainId} cannot be read yet at block ${range.anchorBlockNumber}`);
      }
      // That block can be some blocks old. Until the latest one says the same, there is no answer.
      const live = await chain.getContextGraphLiveAuthority!(onChainId, { signal });
      if (live === null || live.active !== settled.active
        || (live.owner !== undefined && live.owner.toLowerCase() !== settled.owner.toLowerCase())) {
        throw new Error(`its registration ${onChainId} is not the same at the latest block as at block ${range.anchorBlockNumber}`);
      }
      return [settled, live] as const;
    }, { label: `the read of registration ${onChainId}`, timeoutMs: claim.timeoutMs });
  } catch (error) {
    throw registrationLookupError(contextGraphId, error);
  }
  if (latest.owner === undefined) throw ownerUnreadable();
  if (entry.nameHash !== null && entry.nameHash !== claim.nameHash) {
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `this node holds ${onChainId} as its number, and that is the registration of another name. ` +
      'The number on this node is wrong, not the id.',
      ' Restart the node, which drops a number that belongs to another name, and register again.',
    );
  }
  const owner = entry.owner.toLowerCase();
  if (owner !== claim.curator.toLowerCase()) {
    if (owner !== claim.wallet?.toLowerCase()) {
      throw new ContextGraphNameTakenError(
        contextGraphId,
        `its name is on chain as ${onChainId}, registered by ${entry.owner}. That is neither the graph's local ` +
        'curator nor the wallet this node registers with.',
      );
    }
    // The chain names only the wallet. Whose graph it registered can be in the id or in the metadata.
    const another = [deriveCuratorDidFromCgId(contextGraphId), ...await claim.namedCurators()]
      .map((did) => /^did:dkg:agent:(0x[0-9a-f]{40})$/iu.exec(did ?? '')?.[1])
      .find((address) => address !== undefined && address.toLowerCase() !== claim.curator.toLowerCase());
    if (another !== undefined) {
      throw new ContextGraphNameTakenError(
        contextGraphId,
        `its name is on chain as ${onChainId}, and its id or metadata names ${another} as its curator, not ${claim.curator}.`,
      );
    }
  }
  if (!entry.active) {
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `its registration ${onChainId} is not active any more.`,
    );
  }
  if (entry.accessPolicy !== accessPolicy) {
    const policyName = (policy: number) => (policy === LOCAL_ACCESS_CURATED ? 'private' : 'public');
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `its registration ${onChainId} is ${policyName(entry.accessPolicy)}, the graph on this node is ` +
      `${policyName(accessPolicy)}, and the access policy of a registration cannot change.`,
      ' To use the registered graph, subscribe to it instead of creating it. Otherwise create this one under another id.',
    );
  }
  if (accessPolicy === LOCAL_ACCESS_CURATED) {
    const members = await claim.localMembers();
    const onChainOnly = agentsMissingFrom(members, latest.participantAgents);
    const localOnly = agentsMissingFrom(latest.participantAgents, members);
    if (onChainOnly.length > 0 || localOnly.length > 0) {
      throw new ContextGraphNameTakenError(
        contextGraphId,
        `the participants of its registration ${onChainId} are not the agents this node allows. The participants on ` +
        `chain get the content of a private graph.${listAgents('On chain only', onChainOnly)}${listAgents('On this node only', localOnly)}`,
        ' Add or remove agents, here or on a node that uses the registration, until both lists are the same, and ' +
        'register again. Otherwise create the graph under another id.',
      );
    }
  }
  return entry;
}

function agentsMissingFrom(list: readonly string[], agents: readonly string[]): string[] {
  const listed = new Set(list.map((agent) => agent.toLowerCase()));
  return agents.filter((agent) => !listed.has(agent.toLowerCase()));
}

/** One sentence with the first three agents and how many more there are. */
function listAgents(where: string, agents: readonly string[]): string {
  if (agents.length === 0) return '';
  return ` ${where}: ${agents.slice(0, 3).join(', ')}${agents.length > 3 ? ` and ${agents.length - 3} more` : ''}.`;
}

/** For the log: what a registration that was on chain before keeps of its own settings. */
export function tookOverRegistration(own: ContextGraphStorageEntry, publishPolicy: number): string {
  return 'was on chain before, so no transaction was sent' + (own.publishPolicy === publishPolicy
    ? ''
    : ` (it keeps its publish policy ${own.publishPolicy}; this call asked for ${publishPolicy})`);
}
