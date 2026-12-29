// SPDX-License-Identifier: Apache-2.0

/**
 * What proves that a peer acts for a member of a private context graph.
 *
 * The member list says which wallets are members. That a peer or a node key
 * acts for one of them takes the wallet's own signature: a delegation the
 * wallet signed for exactly that peer or key and this graph, or a sync request
 * for this graph the wallet signed on that peer. What a peer states about
 * itself or others (its agent profile, a metadata page) proves neither.
 */

import {
  assertSafeIri,
  CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  deriveCuratorDidFromCgId,
  DKG_ONTOLOGY,
  isSafeIri,
} from '@origintrail-official/dkg-core';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { verifyAgentDelegation, type SignedAgentDelegation } from './auth/agent-delegation.js';
import { ACCESS_ROW_ROOT_PREDICATES, memberDelegationPrefix } from './curator-meta-member-list.js';
import { MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS } from './dkg-agent-constants.js';
import { joinDelegationScope } from './dkg-agent-helpers.js';
import { strip, stripLiteral } from './dkg-agent-utils.js';
import type { ContextGraphDelegationMeta, ContextGraphMetaRecord } from './internal/context-graph-meta-record.js';
import { createMainThreadTimeSlice } from './main-thread-time-slice.js';
import { FORMER_MEMBER_PREDICATES, judgeFormerMembers, settleFormerMembers, type PendingReadmissions } from './member-readmission.js';
import { keepPeerStatedRegistrations } from './peer-stated-registration.js';
import { newestStatedGeneration, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from './private-roster-version.js';

/**
 * The whole signed delegation in one row of its subject, next to the plain rows.
 * Versions that do not know the predicate keep and relay it unread.
 */
export const SIGNED_DELEGATION_PREDICATE = 'https://dkg.network/ontology#signedDelegation';

const joinRequestPrefix = (contextGraphId: string): string => `did:dkg:join-request:${contextGraphId}:`;
const AGENT_DID_PREFIX = 'did:dkg:agent:';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const MAX_VERIFIED_DELEGATIONS = 4_096;
/** The curator keeps one per member. Other nodes keep an older one beside it until the curator's next answer. */
export const MAX_SIGNED_DELEGATIONS_PER_MEMBER = 16;
/** Four for each member a registered graph can have. The curator's next answer brings what is left over. */
export const MAX_NEW_DELEGATIONS_PER_INSERT = 4 * MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS;
const MAX_SIGNED_PEER_WALLETS = 4_096;
/** Members sign a sync request on every connect and reconcile, so a live member renews this many times over. */
export const SIGNED_PEER_WALLET_TTL_MS = 24 * 60 * 60 * 1_000;

type DelegationTerms = Pick<SignedAgentDelegation,
  'issuedAtMs' | 'expiresAtMs' | 'delegateePeerId' | 'delegateeOpKey' | 'signature'>;

/** One literal without characters RDF escapes. The agent and scope follow from the subject and the graph. */
export function encodeSignedDelegation(delegation: DelegationTerms): string {
  return new URLSearchParams({
    issuedAt: String(delegation.issuedAtMs),
    ...(delegation.expiresAtMs ? { expiresAt: String(delegation.expiresAtMs) } : {}),
    ...(delegation.delegateePeerId ? { peer: delegation.delegateePeerId } : {}),
    ...(delegation.delegateeOpKey ? { key: delegation.delegateeOpKey.toLowerCase() } : {}),
    signature: delegation.signature,
  }).toString();
}

function decodeSignedDelegation(encoded: string): DelegationTerms {
  const terms = new URLSearchParams(encoded);
  return {
    issuedAtMs: Number(terms.get('issuedAt') ?? Number.NaN),
    ...(terms.has('expiresAt') ? { expiresAtMs: Number(terms.get('expiresAt')) } : {}),
    ...(terms.has('peer') ? { delegateePeerId: terms.get('peer')! } : {}),
    ...(terms.has('key') ? { delegateeOpKey: terms.get('key')! } : {}),
    signature: terms.get('signature') ?? '',
  };
}

/**
 * Versions that stored a delegation without its signature kept the signed
 * request it came from, on the curator's node: take the signature from there.
 */
export async function loadApprovedRequestSignatures(
  store: TripleStore,
  contextGraphId: string,
  delegations: readonly ContextGraphDelegationMeta[],
  options: QueryOptions,
): Promise<void> {
  const prefix = memberDelegationPrefix(contextGraphId);
  const byRequest = new Map<string, ContextGraphDelegationMeta>();
  for (const delegation of delegations) {
    const request = `${joinRequestPrefix(contextGraphId)}${delegation.uri.slice(prefix.length)}`;
    if (delegation.signed.length === 0 && delegation.uri.startsWith(prefix) && isSafeIri(request)) byRequest.set(request, delegation);
  }
  if (byRequest.size === 0) return;
  const result = await store.query(
    `SELECT ?request ?signature ?issuedAt ?expiresAt ?peer ?key WHERE {
      GRAPH <${contextGraphMetaGraphUri(contextGraphId)}> {
        VALUES ?request { ${[...byRequest.keys()].map((request) => `<${request}>`).join(' ')} }
        ?request <https://dkg.network/ontology#requestStatus> "approved" ;
                 <https://dkg.network/ontology#signature> ?signature ;
                 <https://dkg.network/ontology#requestTimestamp> ?issuedAt .
        OPTIONAL { ?request <${DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT}> ?expiresAt }
        OPTIONAL { ?request <${DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_PEER}> ?peer }
        OPTIONAL { ?request <${DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_KEY}> ?key }
      }
    }`,
    options,
  );
  if (result.type !== 'bindings') return;
  for (const row of result.bindings) {
    const value = (name: string): string | undefined => (row[name] ? stripLiteral(strip(row[name])) : undefined);
    const expiresAt = value('expiresAt');
    byRequest.get(value('request') ?? '')?.signed.push(encodeSignedDelegation({
      issuedAtMs: Number(value('issuedAt')),
      ...(expiresAt === undefined ? {} : { expiresAtMs: Number(expiresAt) }),
      delegateePeerId: value('peer'),
      delegateeOpKey: value('key'),
      signature: value('signature') ?? '',
    }));
  }
}

/** Signature results by scope, agent and terms; recovering a signer costs too much for every sync page. */
const verifiedDelegations = new Map<string, boolean>();

function hasSignatureOf(agentAddress: string, scope: string, terms: DelegationTerms): boolean {
  try {
    verifyAgentDelegation({ ...terms, agentAddress, scope }, { expectedScope: scope, nowMs: terms.issuedAtMs });
    return true;
  } catch {
    return false;
  }
}

function isSignedBy(agentAddress: string, scope: string, encoded: string, terms: DelegationTerms): boolean {
  const key = `${scope}\n${agentAddress}\n${encoded}`;
  let signed = verifiedDelegations.get(key);
  if (signed === undefined) {
    signed = hasSignatureOf(agentAddress, scope, terms);
    if (verifiedDelegations.size >= MAX_VERIFIED_DELEGATIONS) verifiedDelegations.delete(verifiedDelegations.keys().next().value!);
    verifiedDelegations.set(key, signed);
  }
  return signed;
}

/**
 * The peers or keys each member delegated, by lowercased member address. A
 * delegation counts only with its member's signature over this deployment, this
 * graph and that peer or key, and until it expires. Of each member the newest
 * {@link MAX_SIGNED_DELEGATIONS_PER_MEMBER} that it signed are read; others,
 * which were stored before they were checked, do not take their place.
 */
export function provenDelegatees(
  meta: ContextGraphMetaRecord,
  deploymentId: string | undefined,
  field: 'delegateePeerId' | 'delegateeOpKey',
): Map<string, string[]> {
  const proven = new Map<string, string[]>();
  if (meta.delegations.length === 0 || !deploymentId) return proven;
  const scope = joinDelegationScope(deploymentId, meta.id);
  const prefix = memberDelegationPrefix(meta.id);
  const members = new Set([...meta.allowedAgents, ...meta.participantAgents].map((agent) => agent.toLowerCase()));
  for (const agent of meta.revokedAgents) members.delete(agent.toLowerCase());
  const now = Date.now();
  const current = new Map<string, { readonly encoded: string; readonly terms: DelegationTerms; readonly value: string }[]>();
  for (const { uri, signed } of meta.delegations) {
    const agent = uri.startsWith(prefix) ? uri.slice(prefix.length).toLowerCase() : '';
    if (!members.has(agent)) continue;
    for (const encoded of signed) {
      const terms = decodeSignedDelegation(encoded);
      const value = terms[field];
      if (!value || !(terms.issuedAtMs <= now + 5_000)) continue;
      if (terms.expiresAtMs !== undefined && !(terms.expiresAtMs > now)) continue;
      const delegations = current.get(agent);
      if (delegations === undefined) current.set(agent, [{ encoded, terms, value }]);
      else delegations.push({ encoded, terms, value });
    }
  }
  for (const [agent, delegations] of current) {
    delegations.sort((left, right) => right.terms.issuedAtMs - left.terms.issuedAtMs);
    let read = 0;
    for (const { encoded, terms, value } of delegations) {
      if (read === MAX_SIGNED_DELEGATIONS_PER_MEMBER) break;
      if (!isSignedBy(agent, scope, encoded, terms)) continue;
      read += 1;
      const values = proven.get(agent) ?? [];
      if (!values.includes(value)) values.push(value);
      proven.set(agent, values);
    }
  }
  return proven;
}

/** The wallet that last signed a sync request for a graph on each peer, in memory only. */
class SignedPeerWallets {
  private readonly held = new Map<string, { readonly wallet: string; readonly atMs: number }>();

  note(contextGraphId: string, peerId: string, wallet: string): void {
    const key = `${peerId}\n${contextGraphId}`;
    this.held.delete(key);
    if (this.held.size >= MAX_SIGNED_PEER_WALLETS) this.held.delete(this.held.keys().next().value!);
    this.held.set(key, { wallet: wallet.toLowerCase(), atMs: Date.now() });
  }

  walletOf(contextGraphId: string, peerId: string): string | undefined {
    const held = this.held.get(`${peerId}\n${contextGraphId}`);
    return held !== undefined && Date.now() - held.atMs < SIGNED_PEER_WALLET_TTL_MS ? held.wallet : undefined;
  }

  /** The peer that `wallet` signed on last for this graph. */
  peerOf(contextGraphId: string, wallet: string): string | undefined {
    return [...this.held.keys()].reverse().map((key) => key.split('\n') as [string, string])
      .find(([peerId, id]) => id === contextGraphId && this.walletOf(id, peerId) === wallet.toLowerCase())?.[0];
  }
}

const signedPeerWallets = new WeakMap<object, SignedPeerWallets>();

export function signedPeerWalletsOf(agent: object): SignedPeerWallets {
  let wallets = signedPeerWallets.get(agent);
  if (wallets === undefined) signedPeerWallets.set(agent, wallets = new SignedPeerWallets());
  return wallets;
}

/**
 * Per node and graph: when to ask the curator (again) about the member list
 * held since before this start. Never again once the curator has answered.
 */
const heldListChecks = new WeakMap<object, Map<string, number>>();
const HELD_LIST_CHECK_RETRY_MS = 60 * 60 * 1_000;

function heldListChecksOf(host: object): Map<string, number> {
  let checks = heldListChecks.get(host);
  if (checks === undefined) heldListChecks.set(host, checks = new Map());
  return checks;
}

/** Ask each graph's curator for its member list, in the background; without an answer nothing changes. */
export function askCuratorsForMembers(host: PeerMetadataHost, contextGraphIds: Iterable<string>): void {
  for (const id of contextGraphIds) {
    void host.refreshMetaFromCurator(id)
      .then((answered) => { if (answered) heldListChecksOf(host).set(id, Infinity); }, () => {});
  }
}

interface CuratorPeerHost {
  readonly localApprovedAgentByCG?: ReadonlyMap<string, string>;
  readRequesterJoinRequestState?(contextGraphId: string, agentAddress: string): Promise<{
    readonly status: string; readonly curatorPeerId?: string;
  } | null>;
}

/** The peer that approved this node's join request; kept outside the metadata peers can add to. */
export async function approvingCuratorPeerId(host: object, contextGraphId: string): Promise<string | undefined> {
  const { localApprovedAgentByCG } = host as CuratorPeerHost;
  const approvedAgent = localApprovedAgentByCG?.get(contextGraphId);
  if (approvedAgent === undefined) return undefined;
  const state = await (host as CuratorPeerHost).readRequesterJoinRequestState?.(contextGraphId, approvedAgent).catch(() => null);
  return state?.status === 'approved' ? state.curatorPeerId : undefined;
}

export interface PeerMetadataHost extends CuratorPeerHost {
  readonly store: TripleStore;
  readonly localAgents: ReadonlyMap<string, unknown>;
  readonly chain?: { readonly deploymentId?: string };
  getCgMeta(contextGraphId: string): Promise<ContextGraphMetaRecord>;
  getOwnCgMetaFacts(contextGraphId: string): Promise<ContextGraphMetaRecord>;
  readRfc64PrivateRosterVersionV1(contextGraphId: string): Promise<string>;
  refreshMetaFromCurator(contextGraphId: string): Promise<boolean>;
  /** Whether this node created the graph as its owner, so that its own registration state counts. */
  isOwnCreation?(contextGraphId: string): boolean;
}

const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/u;
/** The rows about removed members admit nobody; {@link judgeFormerMembers} compares them. */
const MEMBER_ROWS: ReadonlySet<string> = new Set(
  [...ACCESS_ROW_ROOT_PREDICATES].filter((predicate) => !FORMER_MEMBER_PREDICATES.has(predicate)),
);
/** Who is asked for the member list: the first definition a node holds keeps them. */
const OWNER_ROWS: ReadonlySet<string> = new Set([DKG_ONTOLOGY.DKG_CREATOR, DKG_ONTOLOGY.DKG_CURATOR]);
/** Which registration is the graph's own: only its curator says so, because its participants get the content. */
const REGISTRATION_ROWS: ReadonlySet<string> = new Set([
  CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`, DKG_ONTOLOGY.DKG_REGISTRATION_STATUS,
]);

const walletOfDid = (did: string): string | undefined => {
  const wallet = did.startsWith(AGENT_DID_PREFIX) ? did.slice(AGENT_DID_PREFIX.length).toLowerCase() : '';
  return /^0x[0-9a-f]{40}$/u.test(wallet) ? wallet : undefined;
};

/** The one wallet this node takes as the graph's curator: the id's own, unless the held definition differs. */
export function curatorWalletOf(contextGraphId: string, own: ContextGraphMetaRecord): string | undefined {
  const structural = walletOfDid(deriveCuratorDidFromCgId(contextGraphId) ?? '');
  const held = own.curators.map(walletOfDid);
  if (structural !== undefined) return held.length === 0 || held.includes(structural) ? structural : undefined;
  return held.length === 1 ? held[0] : undefined;
}

/** Whether one of the list versions a page states is newer than the one held, or the held one can't be read. */
async function statesNewerList(host: PeerMetadataHost, contextGraphId: string, stated: readonly Quad[]): Promise<boolean> {
  const newest = newestStatedGeneration(stated);
  if (newest === undefined) return false;
  const held = await host.readRfc64PrivateRosterVersionV1(contextGraphId).then((version) => BigInt(version), () => undefined);
  return held === undefined || newest > held;
}

/**
 * The signed delegations among the rows from a peer that this node does not store: the wallet they are for did not
 * sign them, or, on a page that is not the curator's, they are too many new ones at once.
 */
export async function unprovenDelegations(
  contextGraphId: string, deploymentId: string | undefined, rows: readonly Quad[],
  { held = [], limit = Infinity }: { readonly held?: readonly ContextGraphDelegationMeta[]; readonly limit?: number } = {},
): Promise<ReadonlySet<Quad>> {
  const unproven = new Set<Quad>();
  if (!deploymentId) return unproven; // Such a node counts none.
  const scope = joinDelegationScope(deploymentId, contextGraphId);
  const prefix = memberDelegationPrefix(contextGraphId);
  const heldBySubject = new Map(held.map(({ uri, signed }) => [uri, new Set(signed)]));
  const nextSlice = createMainThreadTimeSlice();
  let checks = 0;
  for (const row of rows) {
    if (row.predicate !== SIGNED_DELEGATION_PREDICATE || !row.subject.startsWith(prefix)) continue;
    const encoded = stripLiteral(row.object);
    if (heldBySubject.get(row.subject)?.has(encoded)) continue;
    checks += 1;
    const agent = row.subject.slice(prefix.length).toLowerCase();
    if (checks > limit || !isSignedBy(agent, scope, encoded, decodeSignedDelegation(encoded))) unproven.add(row);
    await nextSlice();
  }
  return unproven;
}

export interface AdmittedPeerMetadata {
  /** The part of the page this node stores. */
  readonly quads: Quad[];
  /** The graphs whose member list this node should ask the curator for. */
  readonly askCurator: ReadonlySet<string>;
  /** What is left to do once the page is stored, by graph. For {@link settlePeerMetadata}. */
  readonly pending: ReadonlyMap<string, PendingReadmissions>;
  /** The registration rows of a curator's page, by graph. They replace the ones this node holds. */
  readonly registrations: ReadonlyMap<string, readonly Quad[]>;
}

/**
 * Decide what this node takes from a peer's metadata page. Nothing is stored here.
 *
 * A private graph's member list comes from its curator: with the curator's
 * refresh, or in a page from a peer proven to be the curator's. Any other page
 * adds only this node's own agents and the curator, which admits nobody else.
 * The list's version comes from the curator with it; a newer one in another
 * page says that the list changed, so the curator is asked. A signed delegation
 * can come from any peer, but only with the signature of the wallet it is for,
 * also from the curator. Which registration the graph has comes from the
 * curator alone, too: its page replaces what this node holds, and a number in
 * another page is a reason to ask the curator.
 */
async function admitPeerMetadata(
  host: PeerMetadataHost,
  quads: Quad[],
  fromPeerId: string | undefined,
): Promise<AdmittedPeerMetadata> {
  const governed = new Map<string, Quad[]>();
  for (const quad of quads) {
    const contextGraphId = META_GRAPH.exec(quad.graph)?.[1];
    if (contextGraphId === undefined) continue;
    const isRootRow = quad.subject === contextGraphDataGraphUri(contextGraphId)
      && (ACCESS_ROW_ROOT_PREDICATES.has(quad.predicate) || OWNER_ROWS.has(quad.predicate) || REGISTRATION_ROWS.has(quad.predicate)
        || quad.predicate === RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1);
    const isDelegation = quad.predicate === SIGNED_DELEGATION_PREDICATE && quad.subject.startsWith(memberDelegationPrefix(contextGraphId));
    // Join requests are the curator's own records; no node serves them.
    if (!isRootRow && !isDelegation && !quad.subject.startsWith(joinRequestPrefix(contextGraphId))) continue;
    const rows = governed.get(contextGraphId);
    if (rows === undefined) governed.set(contextGraphId, [quad]);
    else rows.push(quad);
  }
  const askCurator = new Set<string>();
  const pending = new Map<string, PendingReadmissions>();
  const registrations = new Map<string, readonly Quad[]>();
  const dropped = new Set<Quad>();
  const added: Quad[] = [];
  for (const [contextGraphId, rows] of governed) {
    const known = await host.getCgMeta(contextGraphId);
    const policy = known.accessPolicy?.trim().toLowerCase();
    const root = contextGraphDataGraphUri(contextGraphId);
    const statedPolicies = quads.filter((quad) => quad.graph === rows[0]!.graph && quad.subject === root
      && quad.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY).map((quad) => stripLiteral(quad.object).trim().toLowerCase());
    if (policy === 'public' && !statedPolicies.includes('private')) continue;
    const own = await host.getOwnCgMetaFacts(contextGraphId);
    const curator = curatorWalletOf(contextGraphId, own);
    const approvingPeerId = await approvingCuratorPeerId(host, contextGraphId);
    const fromCurator = fromPeerId !== undefined && (approvingPeerId === fromPeerId
      || (curator !== undefined && signedPeerWalletsOf(host).walletOf(contextGraphId, fromPeerId) === curator));
    const stated = fromCurator ? rows.filter((quad) => quad.subject === root && REGISTRATION_ROWS.has(quad.predicate)) : [];
    if (stated.length > 0 && host.isOwnCreation?.(contextGraphId) !== true) {
      registrations.set(contextGraphId, stated);
      // A page can end between the state and the number: the whole definition decides then.
      if (own.ownRegistration.onChainId !== undefined && stated.some((quad) => quad.predicate === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS)
        && !statesNumberOrNone(stated)) askCurator.add(contextGraphId);
    }
    // Its curator now says private: a number from while it counted as public needs the whole definition.
    if (policy === 'public' && own.ownRegistration.onChainId !== undefined && !statesNumberOrNone(stated)) askCurator.add(contextGraphId);
    if (policy === 'public') continue;
    const ownAgents = new Set([...host.localAgents.keys()].map((address) => address.toLowerCase()));
    if (curator !== undefined) ownAgents.add(curator);
    const heldOwner = new Map<string, string | undefined>([
      [DKG_ONTOLOGY.DKG_CREATOR, own.creators[0]], [DKG_ONTOLOGY.DKG_CURATOR, own.curators[0]],
    ]);
    const heldMembers = new Set([
      ...own.allowedAgents, ...own.participantAgents, ...own.revokedAgents, ...own.allowedPeers, ...own.participantIdentityIds,
    ].map((value) => value.toLowerCase()));
    // Without a chain roster, a list held since before this start is checked with the curator once.
    const checks = heldListChecksOf(host);
    const holdsOthers = [...heldMembers].some((member) => !ownAgents.has(member));
    if (holdsOthers && known.onChainId === undefined && (own.creators.length === 1 || approvingPeerId !== undefined)
      && (checks.get(contextGraphId) ?? 0) <= Date.now()) {
      checks.set(contextGraphId, Date.now() + HELD_LIST_CHECK_RETRY_MS);
      askCurator.add(contextGraphId);
    }
    const unproven = await unprovenDelegations(contextGraphId, host.chain?.deploymentId, rows,
      fromCurator ? undefined : { held: known.delegations, limit: MAX_NEW_DELEGATIONS_PER_INSERT });
    const former = await judgeFormerMembers(host.store, contextGraphId, rows, fromCurator ? 'curator-page' : 'other-node');
    if (former.pending !== undefined) pending.set(contextGraphId, former.pending);
    for (const quad of [...unproven, ...former.outdated]) dropped.add(quad);
    added.push(...former.added);
    if (former.askCurator) askCurator.add(contextGraphId);
    if (fromCurator) {
      if (!holdsOthers) checks.set(contextGraphId, Infinity);
      continue;
    }
    let gated = known.hasAgentGate || known.hasPeerGate;
    const statesPublic = policy === undefined && !gated && statedPolicies.includes('public');
    let droppedMemberRow = false;
    if (!askCurator.has(contextGraphId) && await statesNewerList(host, contextGraphId, rows)) askCurator.add(contextGraphId);
    for (const quad of rows) {
      if (quad.predicate === SIGNED_DELEGATION_PREDICATE || FORMER_MEMBER_PREDICATES.has(quad.predicate)) continue;
      const value = stripLiteral(quad.object);
      if (REGISTRATION_ROWS.has(quad.predicate) && quad.subject === root) {
        if (statesPublic) continue;
        dropped.add(quad);
        if (quad.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE && value !== own.ownRegistration.onChainId) askCurator.add(contextGraphId);
        continue;
      }
      if (OWNER_ROWS.has(quad.predicate) && quad.subject === root) {
        const held = heldOwner.get(quad.predicate);
        if (held === undefined) heldOwner.set(quad.predicate, value);
        else if (held !== value) dropped.add(quad);
        continue;
      }
      const namesAgent = quad.predicate === DKG_ONTOLOGY.DKG_ALLOWED_AGENT || quad.predicate === DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT;
      if (namesAgent && ownAgents.has(value.toLowerCase())) {
        gated = true;
        continue;
      }
      dropped.add(quad);
      if (!MEMBER_ROWS.has(quad.predicate)) continue;
      droppedMemberRow = true;
      if (!heldMembers.has(value.toLowerCase())) askCurator.add(contextGraphId);
    }
    // Without a policy, a member list is what makes a graph private: keep it gated, for nobody.
    if (droppedMemberRow && !gated && policy === undefined && statedPolicies.length === 0) {
      added.push({ subject: root, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${ZERO_ADDRESS}"`, graph: rows[0]!.graph });
    }
  }
  const unchanged = dropped.size === 0 && added.length === 0;
  return { quads: unchanged ? quads : [...quads.filter((quad) => !dropped.has(quad)), ...added], askCurator, pending, registrations };
}

/** Whether registration rows name a number, or say that there is none. */
function statesNumberOrNone(stated: readonly Quad[]): boolean {
  return stated.some((quad) => quad.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE)
    || stated.some((quad) => quad.predicate === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS && stripLiteral(quad.object).trim() === 'unregistered');
}

/** Remove the registration rows this node holds beside the ones that the curator's page states. */
async function settleRegistration(store: TripleStore, contextGraphId: string, stated: readonly Quad[]): Promise<void> {
  const [graph, subject] = [contextGraphMetaGraphUri(contextGraphId), contextGraphDataGraphUri(contextGraphId)];
  const states = new Set(stated.map((quad) => quad.predicate));
  if (statesNumberOrNone(stated)) states.add(CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE);
  const kept = new Set(stated.map((quad) => `${quad.predicate} ${stripLiteral(quad.object)}`));
  const held = await store.query(
    `SELECT ?predicate ?value WHERE { GRAPH <${assertSafeIri(graph)}> { <${assertSafeIri(subject)}> ?predicate ?value .
      VALUES ?predicate { ${[...REGISTRATION_ROWS].map((predicate) => `<${predicate}>`).join(' ')} } } }`,
    { source: 'agent.contextGraph.curatorRegistration' },
  );
  const outdated = (held.type === 'bindings' ? held.bindings : [])
    .map((row) => ({ graph, subject, predicate: row['predicate']!, object: row['value']! }))
    .filter((quad) => states.has(quad.predicate) && !kept.has(`${quad.predicate} ${stripLiteral(quad.object)}`));
  if (outdated.length > 0) await store.delete(outdated);
}

/** What this node stores of a peer's page. Which registrations and further curators come from there is kept beside it. */
export async function admitPeerPage(
  host: PeerMetadataHost,
  quads: Quad[],
  fromPeerId: string | undefined,
): Promise<AdmittedPeerMetadata> {
  const admitted = await admitPeerMetadata(host, quads, fromPeerId);
  await keepPeerStatedRegistrations(host, admitted.quads, async (contextGraphId, own) => {
    if (fromPeerId === undefined) return false;
    if (await approvingCuratorPeerId(host, contextGraphId) === fromPeerId) return true;
    const curator = curatorWalletOf(contextGraphId, own);
    return curator !== undefined && signedPeerWalletsOf(host).walletOf(contextGraphId, fromPeerId) === curator;
  });
  return admitted;
}

/** The other half of {@link admitPeerPage}, once the page is stored: the members it takes back count again. */
export async function settlePeerMetadata(
  store: TripleStore, { pending, registrations }: AdmittedPeerMetadata, markDirty: (contextGraphId: string) => void,
): Promise<void> {
  for (const [contextGraphId, readmissions] of pending) {
    // The end of a removal is an update, which does not say what graph it is about.
    try { await settleFormerMembers(store, contextGraphId, readmissions); } finally { markDirty(contextGraphId); }
  }
  for (const [contextGraphId, stated] of registrations) await settleRegistration(store, contextGraphId, stated);
}
