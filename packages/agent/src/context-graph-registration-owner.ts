// SPDX-License-Identifier: Apache-2.0
/**
 * Who a context graph belongs to when this node registers it.
 *
 * A graph can have no curator here: the ones a node creates at start have none
 * on purpose, and so can one that the node only follows. The registration then
 * makes the calling agent its curator. That is written only once the
 * registration goes ahead, and before its transaction: a registration that is
 * refused leaves the graph as it was, and one that is cut off after the
 * transaction still finds the curator.
 */
import {
  contextGraphDataUri, contextGraphMetadataHomeGraph, contextGraphMetaUri, DKG_ONTOLOGY,
} from '@origintrail-official/dkg-core';
import { deleteByPatternWithoutCount, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { buildAuthoritativePublicMetaQuads } from './context-graph-public-meta-proof.js';
import type { DKGAgent } from './dkg-agent.js';

export interface ContextGraphRegistrationOwner {
  /** The DID of the curator, with an EVM address. */
  readonly curatorDid: string;
  /** False for a curator that the registration has to write. */
  readonly stored: boolean;
}

/** The agent that asked for the registration, and the one that stands in when none did. */
export interface ContextGraphRegistrationCaller {
  readonly callerAgentAddress: string | undefined;
  readonly defaultAgentAddress: string | undefined;
}

/**
 * Only the address-scoped curator can register a graph on-chain. Peer IDs are
 * transport contact handles for sync/meta refresh, not EVM authority
 * identifiers. For a legacy local graph that only has a creator peer DID, the
 * local creator node may become its address curator with the registration; a
 * foreign peer-only graph must first sync a curator.
 */
export async function resolveContextGraphRegistrationOwner(
  agent: DKGAgent,
  id: string,
  { callerAgentAddress, defaultAgentAddress }: ContextGraphRegistrationCaller,
): Promise<ContextGraphRegistrationOwner> {
  const curator = await agent.getContextGraphCurator(id);
  if (curator && ethers.isAddress(curator.replace(/^did:dkg:agent:/, ''))) return { curatorDid: curator, stored: true };
  if (curator && curator !== `did:dkg:agent:${agent.peerId}`) {
    throw new Error(
      `Context graph "${id}" has a peer-scoped curator (${curator}) and cannot be registered on-chain by this node. ` +
      'Sync address-scoped curator metadata or ask the curator to register it on-chain.',
    );
  }
  const creator = curator ? null : await agent.getContextGraphCreator(id);
  if (creator && !agent.isCallerOrNodeOwner(creator, callerAgentAddress)) {
    throw new Error(
      `Context graph "${id}" has no address-scoped curator and was created by ${creator}. ` +
      'Sync curator metadata or ask the curator to register it on-chain.',
    );
  }
  const address = callerAgentAddress ?? defaultAgentAddress;
  if (!address || !ethers.isAddress(address)) {
    throw new Error(
      `Context graph "${id}" cannot be registered on-chain without an address-scoped curator. ` +
      'Use an authenticated agent wallet or configure a default agent address.',
    );
  }
  return { curatorDid: `did:dkg:agent:${address}`, stored: false };
}

/**
 * Write what the registration says about the graph and this node lacks:
 *
 * - This node as creator/contact and `owner` as curator, unless the graph has
 *   that curator already. The lookup before it can take minutes, so the owner
 *   is read again: a curator that was synced meanwhile is never replaced.
 * - That the graph is private, if its own metadata has no access policy. On
 *   chain it is private for good, so it has to stay private here when its list
 *   of agents becomes empty, and a member accepts the metadata only if it says
 *   so. What other graphs say about it can change and doesn't count. If its own
 *   metadata says "public", nothing is written and the registration stops.
 *
 * Can be repeated. The caller flushes the store with its next status.
 *
 * `curated` is the access policy of the registration. It also decides where
 * the creator is written, like the rest of the definition. `changed` runs after
 * a write, so that the graph's metadata is read anew.
 */
export async function storeContextGraphRegistrationOwner(
  agent: DKGAgent,
  id: string,
  owner: ContextGraphRegistrationOwner,
  caller: ContextGraphRegistrationCaller,
  options: { readonly curated: boolean; readonly changed: (stored: 'owner' | 'access policy') => void },
): Promise<void> {
  const now = owner.stored ? owner : await resolveContextGraphRegistrationOwner(agent, id, caller);
  if (now.curatorDid.toLowerCase() !== owner.curatorDid.toLowerCase()) {
    throw new Error(
      `Context graph "${id}" got the curator ${now.curatorDid} while its registration was being checked, so nothing was sent. ` +
      'Only the context graph curator can register it on-chain.',
    );
  }

  const metaGraph = contextGraphMetaUri(id);
  const subject = contextGraphDataUri(id);
  const quads: Quad[] = [];
  const ownPolicy = options.curated ? (await agent.getOwnCgMetaFacts(id)).accessPolicy?.trim().toLowerCase() : undefined;
  if (ownPolicy === 'public') {
    throw new Error(
      `Context graph "${id}" is public according to its own metadata, but would be registered as private, so nothing was sent. ` +
      'A registration can\'t be changed from private to public later. Check the access policy of the context graph on this node.',
    );
  }
  if (options.curated && ownPolicy !== 'private') {
    quads.push(
      { subject, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
    );
  }
  if (!now.stored) {
    const definitionGraph = contextGraphMetadataHomeGraph(id, { curated: options.curated });
    // Replace any stray creator/curator (e.g. from a previous build that
    // backfilled per node), so that this registration is the single source of truth.
    await deleteByPatternWithoutCount(agent.store, { graph: definitionGraph, subject, predicate: DKG_ONTOLOGY.DKG_CREATOR });
    await deleteByPatternWithoutCount(agent.store, { graph: metaGraph, subject, predicate: DKG_ONTOLOGY.DKG_CREATOR });
    await deleteByPatternWithoutCount(agent.store, { graph: metaGraph, subject, predicate: DKG_ONTOLOGY.DKG_CURATOR });
    quads.push(
      { subject, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${agent.peerId}`, graph: definitionGraph },
      { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: owner.curatorDid, graph: metaGraph },
    );
    if (!options.curated) quads.push(...buildAuthoritativePublicMetaQuads(id));
  }
  if (quads.length === 0) return;
  await agent.store.insert(quads);
  options.changed(now.stored ? 'access policy' : 'owner');
}
