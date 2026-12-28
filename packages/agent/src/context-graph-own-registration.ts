// SPDX-License-Identifier: Apache-2.0
/**
 * Which registration a private context graph takes, and which of its agents.
 *
 * A registration commits only the hash of a name. A private graph that was
 * created on this node takes a number once its own registration is known: one
 * that this node made, or one that belongs to the graph's owner
 * (`requireOwnRegistration` in context-graph-registered-name.ts). A node that
 * did not create the graph goes by the graph's own metadata.
 */
import {
  CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, DKG_ONTOLOGY, assertSafeIri, contextGraphDataUri, contextGraphMetaGraphUri,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import type { ContextGraphMetaRecord } from './context-graph-meta-projection.js';
import type { OnChainContextGraphFacts } from './context-graph-storage-discovery.js';
import { agentsMissingFrom, registeredByOneOf } from './context-graph-registered-name.js';
import { LOCAL_ACCESS_CURATED } from './dkg-agent-constants.js';

const STATE_BATCH_SIZE = 32;

/** Why a public registration has no authority over a graph whose own metadata says private. */
export const PRIVATE_GRAPH_PUBLIC_REGISTRATION =
  'its registration on chain is public, and its own metadata says private or lists members without an access policy; the '
  + 'access policy of a registration cannot change, so create the graph under another id and share the content there';

/** The same while nobody knows whether that registration is the owner's. */
export const PUBLIC_REGISTRATION_OWNER_UNKNOWN =
  'its registration on chain is public, its own metadata says private, and the owner of the registration could not be read; try again in a moment';

/**
 * Whether the graph's own records say private: its access policy, or, where no
 * policy says otherwise, a list of members beside a definition in its own
 * `_meta`. A public graph is defined in the shared ontology graph, so its list
 * alone says nothing. Defined nowhere here, it counts as private, as in isPrivateContextGraph.
 */
export function ownRecordsSayPrivate(
  meta: Pick<ContextGraphMetaRecord, 'ownRegistration' | 'accessPolicy' | 'declared' | 'hasAgentGate' | 'hasPeerGate'>,
): boolean {
  const { accessPolicy: own, declared } = meta.ownRegistration;
  if (own !== undefined) return own === 'private';
  if (!meta.hasAgentGate && !meta.hasPeerGate) return false;
  return meta.accessPolicy === undefined ? declared === true || !meta.declared : meta.accessPolicy === 'private';
}

/** A private graph before its registration is recorded on this node. */
export interface OpenRegistration {
  readonly status: 'unregistered' | 'pending';
  /** The curators that the graph's own metadata names. */
  readonly curators: readonly string[];
}

/** The wallets whose registration such a graph may use. With several curators, only registering it decides. */
export function ownersOfOpenRegistration(curators: readonly string[], wallet: string | undefined): readonly string[] {
  const curator = curators.length === 1 ? addressOf(curators[0]!) : undefined;
  if (curator === undefined) return [];
  return wallet === undefined ? [curator] : [curator, wallet];
}

/** Whether these chain facts are a live, private registration of one of `owners`. */
export function isOwnersPrivateRegistration(
  facts: Pick<OnChainContextGraphFacts, 'owner' | 'accessPolicy' | 'active'> | undefined,
  owners: readonly string[],
): boolean {
  return facts !== undefined && facts.owner !== null && facts.accessPolicy === LOCAL_ACCESS_CURATED
    && facts.active !== false && registeredByOneOf(facts.owner, owners);
}

/**
 * Which agents of a private registration may be in the graph by the graph's own
 * metadata: all of them when it names this registration, none (`null`) when it
 * names another. Until it names one, only the agents that it lists too, and
 * `null` when it has no list. `notOwners` says that the registration is known
 * to belong to somebody else than the owner of a graph that was created here,
 * so naming it does not count.
 */
export function agentsConfirmedByMetadata(
  facts: Pick<ContextGraphMetaRecord, 'ownRegistration' | 'allowedAgents' | 'participantAgents' | 'revokedAgents'>,
  onChainId: bigint,
  participants: readonly string[],
  notOwners = false,
): readonly string[] | null {
  const named = literal(facts.ownRegistration.onChainId);
  if (named === onChainId.toString()) {
    if (!notOwners) return participants;
  } else if (/^[1-9][0-9]*$/u.test(named)) {
    return null;
  }
  const listed = [...facts.allowedAgents, ...facts.participantAgents];
  if (listed.length === 0) return null;
  const members = agentsMissingFrom(facts.revokedAgents, [...listed, ...facts.ownRegistration.curators].map(withoutDid));
  const notMembers = new Set(agentsMissingFrom(members, participants));
  return participants.filter((agent) => !notMembers.has(agent));
}

/**
 * Of `contextGraphIds`, the graphs that their own metadata calls private and
 * not registered. Only the graph's own `_meta` counts, not the shared ontology.
 */
export async function readOpenPrivateRegistrations(
  store: TripleStore,
  contextGraphIds: readonly string[],
  options: { signal?: AbortSignal } = {},
): Promise<Map<string, OpenRegistration>> {
  const open = new Map<string, OpenRegistration>();
  for (let start = 0; start < contextGraphIds.length; start += STATE_BATCH_SIZE) {
    const idsByUri = new Map(contextGraphIds.slice(start, start + STATE_BATCH_SIZE)
      .map((id) => [contextGraphDataUri(id), id]));
    // Each graph is named, not bound by a variable: a store may go through all of its graphs for a variable.
    const branches = [...idsByUri].map(([uri, id]) => {
      const cg = `<${assertSafeIri(uri)}>`;
      return `{ GRAPH <${assertSafeIri(contextGraphMetaGraphUri(id))}> {
          ${cg} <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?policy .
          ${cg} <${DKG_ONTOLOGY.DKG_REGISTRATION_STATUS}> ?status .
          OPTIONAL { ${cg} <${DKG_ONTOLOGY.DKG_CURATOR}> ?curator }
        } BIND(${cg} AS ?cg) }`;
    });
    const result = await store.query(
      `SELECT ?cg ?policy ?status ?curator WHERE { ${branches.join(' UNION ')} }`,
      { source: 'agent.contextGraph.openPrivateRegistrations', signal: options.signal },
    );
    if (result.type !== 'bindings') throw new Error('invalid answer to the registration status query');
    const found = new Map<string, { statuses: Set<string>; curators: Set<string> }>();
    for (const row of result.bindings) {
      const id = idsByUri.get(literal(row['cg']));
      if (id === undefined || literal(row['policy']).toLowerCase() !== 'private') continue;
      const facts = found.get(id) ?? { statuses: new Set<string>(), curators: new Set<string>() };
      found.set(id, facts);
      facts.statuses.add(literal(row['status']));
      if (row['curator']) facts.curators.add(literal(row['curator']).toLowerCase());
    }
    for (const [id, { statuses, curators }] of found) {
      // Two values are an interrupted status change, so a registration may have been sent.
      const status = statuses.size > 1 || statuses.has('pending') ? 'pending'
        : statuses.has('unregistered') ? 'unregistered' : undefined;
      if (status !== undefined) open.set(id, { status, curators: [...curators] });
    }
  }
  return open;
}

/** The number that a snapshot of a graph's `_meta` names as its registration, if it names exactly one. */
export function namedRegistration(contextGraphId: string, snapshot: readonly Quad[]): string | undefined {
  const subject = contextGraphDataUri(contextGraphId);
  const graph = contextGraphMetaGraphUri(contextGraphId);
  const [named, another] = new Set(snapshot
    .filter((quad) => quad.graph === graph && quad.subject === subject && quad.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE)
    .map((quad) => literal(quad.object)));
  return another === undefined ? named : undefined;
}

function withoutDid(agent: string): string {
  return agent.replace(/^did:dkg:agent:/u, '');
}

function addressOf(curator: string): string | undefined {
  const address = withoutDid(curator);
  return /^0x[0-9a-f]{40}$/iu.test(address) ? address : undefined;
}

function literal(term: string | undefined): string {
  return (term ?? '').replace(/^<|>$/gu, '').replace(/^"|"(?:\^\^<[^>]+>|@[A-Za-z0-9-]+)?$/gu, '').trim();
}
