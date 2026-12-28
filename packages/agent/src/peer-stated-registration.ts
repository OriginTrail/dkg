// SPDX-License-Identifier: Apache-2.0

/**
 * Which rows of a graph's own `_meta` count for whether the graph is registered.
 *
 * Any node that serves a graph can state its registration and its curator. A
 * registration counts when this node or the graph's curator stated it, and a
 * curator when this node holds it as the first one. What another peer adds is
 * stored as before; that it came from there is kept in a graph of this node
 * only, which no node serves or takes from another one.
 */
import {
  contextGraphDataGraphUri, CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, DKG_ONTOLOGY,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import { stripLiteral } from './dkg-agent-utils.js';
import type { ContextGraphMetaRecord } from './internal/context-graph-meta-record.js';
import { approvingCuratorPeerId, curatorWalletOf, signedPeerWalletsOf } from './private-graph-member-proof.js';

const PEER_STATED_GRAPH = 'urn:dkg:local:peer-stated-registrations';
const PEER_STATED = `${PEER_STATED_GRAPH}:row`;
const REGISTRATION = 'registration';
const META_GRAPH = /^did:dkg:context-graph:(.+)\/_meta$/u;
const WALLET = /0x[0-9a-f]{40}/iu;

interface PeerMetadataTarget {
  readonly store: TripleStore;
  getOwnCgMetaFacts(contextGraphId: string): Promise<ContextGraphMetaRecord>;
}

/** By graph subject: `registration`, and the lowercase wallets of the curators. Read from the store once. */
const recordsByStore = new WeakMap<TripleStore, Promise<Map<string, Set<string>>>>();

function recordsOf(store: TripleStore): Promise<Map<string, Set<string>>> {
  let records = recordsByStore.get(store);
  if (records === undefined) {
    records = loadRecords(store);
    recordsByStore.set(store, records);
    records.catch(() => recordsByStore.delete(store));
  }
  return records;
}

async function loadRecords(store: TripleStore): Promise<Map<string, Set<string>>> {
  const result = await store.query(
    `SELECT ?graph ?row WHERE { GRAPH <${PEER_STATED_GRAPH}> { ?graph <${PEER_STATED}> ?row } }`,
    { source: 'agent.contextGraph.peerStatedRegistrations' },
  );
  if (result.type !== 'bindings') throw new Error('invalid answer to the query for peer-stated registrations');
  const records = new Map<string, Set<string>>();
  for (const { graph, row } of result.bindings) {
    if (graph === undefined || row === undefined) continue;
    const subject = graph.replace(/^<|>$/gu, '');
    records.set(subject, (records.get(subject) ?? new Set()).add(stripLiteral(row)));
  }
  return records;
}

const recordQuad = (subject: string, row: string): Quad => (
  { subject, predicate: PEER_STATED, object: `"${row}"`, graph: PEER_STATED_GRAPH });

/** Whether the graph's own metadata says that it is registered, under any id. */
const saysRegistered = (own: ContextGraphMetaRecord): boolean => (
  own.onChainId !== undefined || own.registrationStatus === 'registered');

const statesRegistration = (quad: Quad): boolean => quad.predicate === CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE
  || (quad.predicate === DKG_ONTOLOGY.DKG_REGISTRATION_STATUS && stripLiteral(quad.object) !== 'unregistered');

/** What the graph's own metadata says about its registration, without what only other peers stated. */
export async function countedRegistrationFacts(
  store: TripleStore, contextGraphId: string, own: ContextGraphMetaRecord,
): Promise<{ readonly registered: boolean; readonly curators: readonly string[] }> {
  const fromPeers = (await recordsOf(store)).get(contextGraphDataGraphUri(contextGraphId));
  return {
    registered: saysRegistered(own) && !fromPeers?.has(REGISTRATION),
    curators: own.curators.filter((curator) => !fromPeers?.has(WALLET.exec(curator)?.[0].toLowerCase() ?? '')),
  };
}

/**
 * The graph's curator or this node stated its registration, so it counts from
 * now on. The caller's own write is done by then, so a store error here does
 * not undo it: the record stays and is read again after a restart.
 */
export async function countStatedRegistration(store: TripleStore, contextGraphId: string): Promise<void> {
  try {
    const records = await recordsOf(store);
    const subject = contextGraphDataGraphUri(contextGraphId);
    const rows = records.get(subject);
    if (rows === undefined) return;
    records.delete(subject);
    await store.delete([...rows].map((row) => recordQuad(subject, row)));
  } catch { /* see above */ }
}

/** Before a page from a peer is stored: keep which registrations and further curators come from there. */
export async function keepPeerStatedRegistrations(host: object, quads: readonly Quad[], fromPeerId: string | undefined): Promise<void> {
  const { store } = host as PeerMetadataTarget;
  const stated = new Map<string, Quad[]>();
  for (const quad of quads) {
    if (quad.predicate !== DKG_ONTOLOGY.DKG_CURATOR && !statesRegistration(quad)) continue;
    const contextGraphId = META_GRAPH.exec(quad.graph)?.[1];
    if (contextGraphId === undefined || quad.subject !== contextGraphDataGraphUri(contextGraphId)) continue;
    stated.set(contextGraphId, [...stated.get(contextGraphId) ?? [], quad]);
  }
  for (const [contextGraphId, rows] of stated) {
    const own = await (host as PeerMetadataTarget).getOwnCgMetaFacts(contextGraphId);
    const { curators } = await countedRegistrationFacts(store, contextGraphId, own);
    const registration = rows.some(statesRegistration);
    if (await isCuratorsPeer(host, contextGraphId, { ...own, curators: [...curators] }, fromPeerId)) {
      if (registration) await countStatedRegistration(store, contextGraphId);
      continue;
    }
    const added = new Set<string>();
    if (registration && !saysRegistered(own)) added.add(REGISTRATION);
    const held = own.curators.map((curator) => curator.toLowerCase());
    for (const row of rows) {
      const wallet = row.predicate === DKG_ONTOLOGY.DKG_CURATOR ? WALLET.exec(row.object)?.[0].toLowerCase() : undefined;
      if (wallet !== undefined && held.length > 0 && !held.some((curator) => curator.includes(wallet))) added.add(wallet);
    }
    const subject = contextGraphDataGraphUri(contextGraphId);
    const records = await recordsOf(store);
    const known = records.get(subject) ?? new Set<string>();
    const missing = [...added].filter((row) => !known.has(row));
    if (missing.length === 0) continue;
    records.set(subject, new Set([...known, ...missing]));
    await store.insert(missing.map((row) => recordQuad(subject, row)));
  }
}

async function isCuratorsPeer(
  host: object, contextGraphId: string, own: ContextGraphMetaRecord, fromPeerId: string | undefined,
): Promise<boolean> {
  if (fromPeerId === undefined) return false;
  if (await approvingCuratorPeerId(host, contextGraphId) === fromPeerId) return true;
  const curator = curatorWalletOf(contextGraphId, own);
  return curator !== undefined && signedPeerWalletsOf(host).walletOf(contextGraphId, fromPeerId) === curator;
}
