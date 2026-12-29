// SPDX-License-Identifier: Apache-2.0
/**
 * What the chain says about a context graph's name before it is registered.
 *
 * The contract accepts the same name again, for the full price. The graph then
 * has two numbers, which cannot be undone, and no node can tell from the name
 * which one is meant. So a registration is sent only for a name that is not on
 * chain. When this owner registered it already, for example from another node,
 * that number is used instead. A retired registration can't be used by anybody
 * and never comes back, so it does not keep the name from being registered anew.
 *
 * Two nodes that register within the same few seconds can still both find the
 * name free: only the contract could refuse the second one.
 */
import {
  hostOnlyRpcText, isContextGraphNameHashAmbiguous, isContextGraphNameHashOvertaken,
  type ChainAdapter, type ContextGraphLiveAuthority, type ContextGraphStorageEntry,
} from '@origintrail-official/dkg-chain';
import { deriveCuratorDidFromCgId, withRetry } from '@origintrail-official/dkg-core';
import { runBoundedOperation } from './bounded-operation.js';
import { CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS, LOCAL_ACCESS_CURATED } from './dkg-agent-constants.js';
import {
  createContextGraphAuthorityError, type ContextGraphAuthorityUnavailableError,
} from './internal/context-graph-authority/context-graph-authority.js';

/** With more registrations of one name than this, none of them is read. */
const MAX_REGISTRATIONS_OF_ONE_NAME = 8;

/** Lookups of one name in a row while other registrations keep overtaking them, and the pause in which endpoints that are a block behind catch up. */
const MAX_OVERTAKEN_LOOKUPS = 8;
const OVERTAKEN_LOOKUP_PAUSE_MS = 2_000;

export type NameLookupChain = Pick<ChainAdapter,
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
  /** What this node itself would write as the publish authority: its publisher, or the owner of the graph's publishing account. */
  readonly publishAuthorities: () => Promise<readonly (string | undefined)[]>;
  /** Every curator that the metadata on this node names, also synced metadata. */
  readonly namedCurators: () => Promise<readonly string[]>;
  readonly accessPolicy: number;
  /** The agents this node gives the content of a private graph to. */
  readonly localMembers: () => Promise<readonly string[]>;
  /** How long the read of a registration that was found may take. */
  readonly timeoutMs: number;
  /** A Context Graph that is on chain already. Endpoints that don't know it yet give no answer about the name. */
  readonly newestContextGraphId?: bigint;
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

/** A registration of this owner that this node doesn't use yet, because the graph here is not the same. */
export interface DifferentRegistration {
  readonly number: string;
  readonly owner: string;
  /** What is different, as the reason why it isn't used. */
  readonly because: string;
  readonly wayOut: string;
}

/**
 * The name is on chain, but this node can't use that registration. The message
 * avoids the phrase "already registered", which clients read as success.
 */
export class ContextGraphNameTakenError extends Error {
  readonly code = 'CONTEXT_GRAPH_NAME_TAKEN';

  /** The answer when that registration can also be from an earlier transaction of this node. */
  readonly #pendingMessage: string;

  /** Known: no earlier transaction of this node can still be mined. */
  nothingOpen = false;

  constructor(
    readonly contextGraphId: string, reason: string, advice = ' Create the graph under another id.', pendingAdvice = advice,
    readonly different?: DifferentRegistration,
  ) {
    const refusal = `Context graph "${contextGraphId}" was not registered and nothing was sent: ${reason}`;
    super(refusal + advice);
    this.name = 'ContextGraphNameTakenError';
    this.#pendingMessage = refusal + pendingAdvice;
  }

  /** The answer after an earlier transaction of this node, which may be the one that is on chain. */
  whilePending(): this {
    if (this.different !== undefined) {
      const { number, owner, because, wayOut } = this.different;
      this.message = `Context graph "${this.contextGraphId}" is on chain as number ${number}, registered by ${owner}, so its registration ` +
        `does not have to be paid again. This node does not use it yet, because ${because} ${wayOut}` +
        (this.nothingOpen ? '' : ' If another node made that registration, the one that this node has sent before may still be mined, so it sends no second one.');
      return this;
    }
    this.message = `${this.#pendingMessage} An earlier registration of this graph from this node may still be mined, so the ` +
      'node keeps it as pending and sends no second one. Registering again only checks the chain.';
    return this;
  }
}

/** Every number in the error of a lookup that found several for one name. */
export function numbersOfName(error: unknown): readonly string[] {
  return (error as { contextGraphIds?: readonly string[] }).contextGraphIds ?? [];
}

/** The reason for a refusal: a name with these numbers. */
export function severalNumbers(ids: readonly string[]): string {
  const numbers = `${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}`;
  return `its name has more than one number on chain${numbers && ` (${numbers})`}, and the node does not choose one for you.`;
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
  { nameHash, newestContextGraphId }: ContextGraphNameClaim,
  signal: AbortSignal,
): Promise<bigint | null> {
  if (typeof chain.resolveContextGraphIdsByNameHashes === 'function') {
    const options = newestContextGraphId === undefined ? { signal } : { signal, newestContextGraphId };
    const onChainId = (await chain.resolveContextGraphIdsByNameHashes([nameHash], options)).get(nameHash);
    if (onChainId === undefined) throw new Error('the lookup left the name out of its answer');
    return onChainId;
  }
  return await chain.resolveContextGraphIdByNameHash?.(nameHash, { signal }) ?? null;
}

/**
 * The entry of this owner's own registration of the name, or `null` when the
 * name is free or has only retired registrations. Anything else throws. The
 * lookup has the longer limit of other name lookups: on a chain without
 * Multicall3 it takes many requests.
 */
export async function findOwnContextGraphRegistration(
  chain: NameLookupChain,
  claim: ContextGraphNameClaim,
  lookupTimeoutMs = CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS,
): Promise<ContextGraphStorageEntry | null> {
  let onChainId: bigint | null;
  try {
    onChainId = await runBoundedOperation(
      (signal) => withRetry(() => lookUpContextGraphName(chain, claim, signal), {
        maxAttempts: MAX_OVERTAKEN_LOOKUPS, baseDelayMs: OVERTAKEN_LOOKUP_PAUSE_MS, maxDelayMs: OVERTAKEN_LOOKUP_PAUSE_MS,
        isRetryable: isContextGraphNameHashOvertaken, signal,
      }),
      { label: 'the name lookup', timeoutMs: lookupTimeoutMs },
    );
  } catch (error) {
    if (isContextGraphNameHashAmbiguous(error)) {
      // One that is retired doesn't count. If none is left, the name is free, and one that is left is meant.
      let ids = numbersOfName(error);
      if (ids.length > 0 && ids.length <= MAX_REGISTRATIONS_OF_ONE_NAME) {
        const active = (await Promise.all(ids.map((id) => readContextGraphRegistration(chain, claim, BigInt(id)))))
          .filter(({ entry }) => entry.active);
        if (active.length === 0) return null;
        if (active.length === 1) return requireOwnRegistration(claim, active[0]!);
        ids = active.map(({ entry }) => entry.contextGraphId);
      }
      throw new ContextGraphNameTakenError(claim.contextGraphId, severalNumbers(ids));
    }
    throw registrationLookupError(claim.contextGraphId, error);
  }
  return onChainId === null ? null : readOwnContextGraphRegistration(chain, claim, onChainId);
}

/** Whether a registration belongs to one of these wallets: the graph's curator, or the wallet that registers for it. */
export function registeredByOneOf(owner: string, wallets: readonly (string | undefined)[]): boolean {
  return wallets.some((wallet) => wallet?.toLowerCase() === owner.toLowerCase());
}

/** One registration at the settled block and at the latest one, which say the same. */
interface ContextGraphRegistration {
  readonly entry: ContextGraphStorageEntry;
  readonly latest: ContextGraphLiveAuthority;
}

/**
 * The entry of `onChainId`, once it is this owner's live registration with the
 * graph's access policy and, for a private graph, with its participants.
 * `null` when it is retired.
 */
export async function readOwnContextGraphRegistration(
  chain: NameLookupChain,
  claim: ContextGraphNameClaim,
  onChainId: bigint,
): Promise<ContextGraphStorageEntry | null> {
  const registration = await readContextGraphRegistration(chain, claim, onChainId);
  return registration.entry.active ? requireOwnRegistration(claim, registration) : null;
}

function ownerUnreadable(contextGraphId: string, onChainId: bigint | string): ContextGraphNameTakenError {
  return new ContextGraphNameTakenError(
    contextGraphId,
    `its name is on chain as ${onChainId}, and this chain adapter cannot read who owns that registration.`,
  );
}

async function readContextGraphRegistration(
  chain: NameLookupChain,
  claim: ContextGraphNameClaim,
  onChainId: bigint,
): Promise<ContextGraphRegistration> {
  if (typeof chain.readContextGraphStorageRange !== 'function' || typeof chain.getContextGraphLiveAuthority !== 'function') {
    throw ownerUnreadable(claim.contextGraphId, onChainId);
  }
  try {
    return await runBoundedOperation(async (signal) => {
      const range = await chain.readContextGraphStorageRange!({ fromId: onChainId, maxIds: 1, signal });
      const settled = range.entries.find((candidate) => candidate.contextGraphId === onChainId.toString());
      if (settled === undefined) {
        throw new Error(`its registration ${onChainId} cannot be read yet at block ${range.anchorBlockNumber}`);
      }
      // That block can be some blocks old. Until the latest one says the same, there is no answer.
      // Somebody waits for this one, so slow endpoints get the time that they have in the read before.
      const live = await chain.getContextGraphLiveAuthority!(onChainId, { signal, policy: 'pointRead' });
      if (live === null || live.active !== settled.active
        || (live.owner !== undefined && live.owner.toLowerCase() !== settled.owner.toLowerCase())) {
        throw new Error(`its registration ${onChainId} is not the same at the latest block as at block ${range.anchorBlockNumber}`);
      }
      return { entry: settled, latest: live };
    }, { label: `the read of registration ${onChainId}`, timeoutMs: claim.timeoutMs });
  } catch (error) {
    throw registrationLookupError(claim.contextGraphId, error);
  }
}

/** The entry of a registration that is not retired, if this owner may use it for the graph. */
async function requireOwnRegistration(
  claim: ContextGraphNameClaim,
  { entry, latest }: ContextGraphRegistration,
): Promise<ContextGraphStorageEntry> {
  const { contextGraphId, accessPolicy } = claim;
  const onChainId = entry.contextGraphId;
  if (latest.owner === undefined) throw ownerUnreadable(contextGraphId, onChainId);
  if (entry.nameHash === null) {
    // Owner and policy also fit any other graph of this wallet, so the number alone proves nothing.
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `this node holds ${onChainId} as its number, and that registration has no name on chain, so it does not say ` +
      'which graph it is for.',
      ' If it is the registration of this graph, publish without registering. Otherwise create the graph under another id.',
    );
  }
  if (entry.nameHash !== claim.nameHash) {
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `this node holds ${onChainId} as its number, and that is the registration of another name. ` +
      'The number on this node is wrong, not the id.',
      ' Restart the node, which drops a number that belongs to another name, and register again.',
    );
  }
  if (!registeredByOneOf(entry.owner, [claim.curator])) {
    if (!registeredByOneOf(entry.owner, [claim.wallet])) {
      throw new ContextGraphNameTakenError(
        contextGraphId,
        `its name is on chain as ${onChainId}, registered by ${entry.owner}. That is neither the graph's local ` +
        'curator nor the wallet this node registers with.',
        undefined,
        ` If this node registered with ${entry.owner} before, let it use that wallet again and register again: it then ` +
        'uses this registration and sends nothing. Otherwise create the graph under another id.',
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
  // The publish authority can change the participants, who get the content of a private graph.
  if (accessPolicy === LOCAL_ACCESS_CURATED && entry.publishAuthority !== null
    && !registeredByOneOf(entry.publishAuthority, [claim.curator, claim.wallet])
    && !registeredByOneOf(entry.publishAuthority, await claim.publishAuthorities().catch((error: unknown) => {
      throw registrationLookupError(contextGraphId, error);
    }))) {
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `its registration ${onChainId} names ${entry.publishAuthority} as its publish authority. That is neither the graph's local `
      + 'curator nor what this node would name there itself.',
      ' If a publishing account backs the graph, register again with that account. Otherwise let the owner of the registration '
      + 'set its publish authority to the curator and register again, or create the graph under another id.',
    );
  }
  if (entry.accessPolicy !== accessPolicy) {
    const policyName = (policy: number) => (policy === LOCAL_ACCESS_CURATED ? 'private' : 'public');
    const [there, here] = [policyName(entry.accessPolicy), policyName(accessPolicy)];
    throw new ContextGraphNameTakenError(
      contextGraphId,
      `its registration ${onChainId} is ${there}, the graph on this node is ` +
      `${here}, and the access policy of a registration cannot change.`,
      ' To use the registered graph, subscribe to it instead of creating it. Otherwise create this one under another id.',
      undefined,
      {
        number: onChainId, owner: entry.owner,
        because: `that registration is ${there} and the graph on this node is ${here}. Both have to be the same.`,
        wayOut: 'The policy on chain cannot change, and no call changes the one on this node: it comes with the metadata of another node ' +
          `of the owner. Once that node has sent the graph as ${there} again, register again, which uses number ${onChainId} and sends ` +
          `nothing. Only if the graph has to be ${here}, create it under another id, which is a new registration and is paid again.`,
      },
    );
  }
  if (accessPolicy === LOCAL_ACCESS_CURATED) {
    const members = await claim.localMembers();
    const onChainOnly = agentsMissingFrom(members, latest.participantAgents);
    const localOnly = agentsMissingFrom(latest.participantAgents, members);
    if (onChainOnly.length > 0 || localOnly.length > 0) {
      const differences = `${listAgents('On chain only', onChainOnly)}${listAgents('On this node only', localOnly)}`;
      throw new ContextGraphNameTakenError(
        contextGraphId,
        `the participants of its registration ${onChainId} are not the agents this node allows. The participants on ` +
        `chain get the content of a private graph.${differences}`,
        ' Add or remove agents, here or on a node that uses the registration, until both lists are the same, and ' +
        'register again. Otherwise create the graph under another id.',
        undefined,
        {
          number: onChainId, owner: entry.owner,
          because: `its participants, who get the content of a private graph, are not the agents this node allows.${differences}`,
          wayOut: 'Add or remove agents, here or on a node that uses the registration, until both lists are the same, and register again, ' +
            `which uses number ${onChainId} and sends nothing. Here agents can be changed once this node has learned the number from ` +
            'the chain, which it does by itself, usually within a minute.',
        },
      );
    }
  }
  return entry;
}

export function agentsMissingFrom(list: readonly string[], agents: readonly string[]): string[] {
  const listed = new Set(list.map((agent) => agent.toLowerCase()));
  return agents.filter((agent) => !listed.has(agent.toLowerCase()));
}

/** One sentence with the first three agents and how many more there are. */
export function listAgents(where: string, agents: readonly string[]): string {
  if (agents.length === 0) return '';
  return ` ${where}: ${agents.slice(0, 3).join(', ')}${agents.length > 3 ? ` and ${agents.length - 3} more` : ''}.`;
}

/** For the log: what a registration that was on chain before keeps of its own settings. */
export function tookOverRegistration(own: ContextGraphStorageEntry, publishPolicy: number): string {
  return 'was on chain before, so no transaction was sent' + (own.publishPolicy === publishPolicy
    ? ''
    : ` (it keeps its publish policy ${own.publishPolicy}; this call asked for ${publishPolicy})`);
}
