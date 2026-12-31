// SPDX-License-Identifier: Apache-2.0

import { waitForRfc64ScheduledResponsibilityDelayV1 } from '../rfc64/abort-v1.js';
import type { ContextGraphMetaRecord } from './context-graph-meta-record.js';

/**
 * The accepted authority of a private graph rests on facts stored on this node:
 * its access policy, its member list with the delegations, and this node's own
 * join. For a graph that is registered on chain the members come from there. The
 * owner's new list, or the registration that the owner's metadata names, tells
 * this node to look. However such a fact changes (the owner's list was fetched, a
 * page or a message brought it, a user changed it here), the metadata projection
 * sees the write. The authority is then refreshed at once, but only when the
 * facts differ from the last ones: storing the same list again must not refresh,
 * since a refresh asks all peers for their lists.
 */
export interface MemberListWatchPorts {
  /** Whether the graph's accepted authority rests on facts stored here. Asked for every write: cheap. */
  watches(contextGraphId: string): boolean;
  /** One reading per graph at a time; a request meanwhile makes one more. */
  schedule(workKey: string, work: (signal: AbortSignal) => Promise<void>): void;
  readFacts(contextGraphId: string, signal: AbortSignal): Promise<string>;
  refresh(contextGraphId: string): void;
}

/** The pause before a reading that a write caused: one for a burst of writes, and never one right after another. */
const MEMBER_LIST_SETTLE_MS = 50;

interface MemberListWatch {
  written(contextGraphId: string): void;
  begin(contextGraphId: string, unwatchedBefore: boolean, acceptedBefore: boolean): void;
  forget(contextGraphId: string): void;
}

const watchByAgent = new WeakMap<object, MemberListWatch>();

/** What to call for every write that may change a graph's facts. */
export function watchMemberLists(agent: object, ports: MemberListWatchPorts): (contextGraphId: string) => void {
  const last = new Map<string, string>();
  const written = new Set<string>();
  const read = (contextGraphId: string): void => {
    ports.schedule(`member-list-watch\0${contextGraphId}`, async (signal) => {
      if (written.has(contextGraphId)) await waitForRfc64ScheduledResponsibilityDelayV1(signal, MEMBER_LIST_SETTLE_MS);
      const mayHaveChanged = written.delete(contextGraphId);
      const facts = await ports.readFacts(contextGraphId, signal).catch(() => undefined);
      if (signal.aborted || !ports.watches(contextGraphId)) return;
      // Written during the first reading: these facts may already be the new ones.
      if (!mayHaveChanged && written.has(contextGraphId)) return;
      const changed = facts === undefined || last.get(contextGraphId) !== facts;
      if (facts === undefined) last.delete(contextGraphId);
      else last.set(contextGraphId, facts);
      // Unread facts count as changed: a change must not wait for the next periodic pass.
      if (mayHaveChanged && changed) ports.refresh(contextGraphId);
    });
  };
  watchByAgent.set(agent, {
    written: (contextGraphId) => {
      if (!ports.watches(contextGraphId)) return;
      written.add(contextGraphId);
      read(contextGraphId);
    },
    begin: (contextGraphId, unwatchedBefore, acceptedBefore) => {
      if ((last.has(contextGraphId) && !unwatchedBefore) || !ports.watches(contextGraphId)) return;
      // Whatever was written while the graph was not watched went by unseen.
      if (unwatchedBefore && acceptedBefore) written.add(contextGraphId);
      read(contextGraphId);
    },
    forget: (contextGraphId) => {
      last.delete(contextGraphId);
      written.delete(contextGraphId);
    },
  });
  return watchByAgent.get(agent)!.written;
}

/**
 * This node follows the graph as a member, and its authority is about to be
 * read: remember the facts, so that the first write is compared like any other.
 * `unwatchedBefore`: it did not follow the graph until now, or not for a moment.
 * `acceptedBefore`: an authority accepted at an earlier time still counts.
 */
export function beginMemberListWatch(
  agent: object, contextGraphId: string, unwatchedBefore: boolean, acceptedBefore: boolean,
): void {
  watchByAgent.get(agent)?.begin(contextGraphId, unwatchedBefore, acceptedBefore);
}

/** This node no longer follows the graph. */
export function forgetMemberList(agent: object, contextGraphId: string): void {
  watchByAgent.get(agent)?.forget(contextGraphId);
}

/** The facts of a graph's metadata that decide who its members are, in an order of their own. */
export function memberListFacts(meta: ContextGraphMetaRecord, rosterVersion: string, ownJoin: unknown): string {
  const sorted = (values: readonly string[]) => [...values].sort();
  // The agents of a registration on chain count as members as far as the graph's own metadata confirms it.
  const { accessPolicy, onChainId, curators } = meta.ownRegistration;
  return JSON.stringify([
    meta.accessPolicy ?? null, rosterVersion, ownJoin ?? null,
    accessPolicy ?? null, onChainId ?? null, sorted(curators), meta.registrationStatus ?? null,
    ...[meta.creators, meta.curators, meta.allowedAgents, meta.participantAgents, meta.participantIdentityIds,
      meta.revokedAgents, meta.allowedPeers,
      meta.delegations.map(({ uri, ...lists }) => JSON.stringify([uri, ...Object.values(lists).map(sorted)]))].map(sorted),
  ]);
}
