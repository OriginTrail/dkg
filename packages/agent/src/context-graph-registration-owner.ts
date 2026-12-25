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
 * Write this node as creator/contact and `owner` as curator, unless the graph
 * has that curator already. The lookup before it can take minutes, so the owner
 * is read again: a curator that was synced meanwhile is never replaced. Can be
 * repeated. The caller flushes the store with its next status.
 *
 * `curated` is the access policy of the registration. It decides where the
 * creator is written, like the rest of the definition. `changed` runs after the
 * write, so that the graph's metadata is read anew.
 */
export async function storeContextGraphRegistrationOwner(
  agent: DKGAgent,
  id: string,
  owner: ContextGraphRegistrationOwner,
  caller: ContextGraphRegistrationCaller,
  options: { readonly curated: boolean; readonly changed: () => void },
): Promise<void> {
  if (owner.stored) return;
  const now = await resolveContextGraphRegistrationOwner(agent, id, caller);
  if (now.curatorDid.toLowerCase() !== owner.curatorDid.toLowerCase()) {
    throw new Error(
      `Context graph "${id}" got the curator ${now.curatorDid} while its registration was being checked, so nothing was sent. ` +
      'Only the context graph curator can register it on-chain.',
    );
  }
  if (now.stored) return;

  const metaGraph = contextGraphMetaUri(id);
  const definitionGraph = contextGraphMetadataHomeGraph(id, { curated: options.curated });
  const subject = contextGraphDataUri(id);
  // Replace any stray creator/curator (e.g. from a previous build that
  // backfilled per node), so that this registration is the single source of truth.
  await deleteByPatternWithoutCount(agent.store, { graph: definitionGraph, subject, predicate: DKG_ONTOLOGY.DKG_CREATOR });
  await deleteByPatternWithoutCount(agent.store, { graph: metaGraph, subject, predicate: DKG_ONTOLOGY.DKG_CREATOR });
  await deleteByPatternWithoutCount(agent.store, { graph: metaGraph, subject, predicate: DKG_ONTOLOGY.DKG_CURATOR });
  const quads: Quad[] = [
    { subject, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${agent.peerId}`, graph: definitionGraph },
    { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: owner.curatorDid, graph: metaGraph },
  ];
  if (!options.curated) quads.push(...buildAuthoritativePublicMetaQuads(id));
  await agent.store.insert(quads);
  options.changed();
}
