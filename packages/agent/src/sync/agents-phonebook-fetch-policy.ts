// SPDX-License-Identifier: Apache-2.0

/** Whether, why and how often a node fetches the `agents` phonebook on demand; `on-demand-agents-phonebook.ts` does it. */

import { parseBooleanEnv } from './agents-meta-policy.js';
import {
  resolveAutomaticSystemContextGraphSync,
  type AutomaticSystemContextGraphSyncOptions,
} from './system-context-graph-policy.js';

/**
 * What asked for the phonebook. A closed set: it is also a metric label.
 * `subscribe` includes startup rehydration, which re-subscribes saved graphs.
 * `share-recipient` is a private share missing a roster member's key (#2849).
 */
export type AgentsPhonebookFetchTrigger = 'subscribe' | 'vm-reconcile' | 'share-recipient';

export type AgentsPhonebookAccessPolicy = 'public' | 'not-public' | 'unknown';

/**
 * What a wallet's entry must give a caller that waits for the phonebook: `key`,
 * a usable encryption key for a private share; `peer`, a peer to route to;
 * `owner`, a peer that has not been asked in vain whether it is the wallet's.
 */
export type AgentsPhonebookWalletNeed = 'key' | 'peer' | 'owner';

export interface OnDemandAgentsPhonebookPolicyOptions extends AutomaticSystemContextGraphSyncOptions {
  /** `DKGAgentConfig.onDemandAgentsPhonebook`. */
  onDemandConfigValue?: boolean;
  /** `DKG_ON_DEMAND_AGENTS_PHONEBOOK`. */
  onDemandEnvValue?: string;
}

/**
 * Whether this node may fetch the phonebook on demand.
 *
 * A node that already syncs the system graphs on every connect (Cores by
 * default, or `DKG_SYNC_SYSTEM_CONTEXT_GRAPHS_ON_CONNECT=1`) has nothing to
 * fetch. Otherwise the kill switch follows the same precedence as that flag:
 * the environment wins over config, and the default is on.
 */
export function resolveOnDemandAgentsPhonebookFetch(
  options: OnDemandAgentsPhonebookPolicyOptions,
): boolean {
  if (resolveAutomaticSystemContextGraphSync(options)) return false;
  const envValue = parseBooleanEnv(options.onDemandEnvValue);
  if (envValue !== undefined) return envValue;
  return options.onDemandConfigValue ?? true;
}

/**
 * Minimum spacing after a fetch that completed, that found every owner and
 * wallet it was asked for, or that was the second partial one in a row. A
 * full fetch is one durable sync of the whole `agents` graph (~75k triples,
 * ~24 s from one Core on Base mainnet in September 2026). Profiles are
 * re-published every 20 minutes and arrive over live `agents` gossip while the
 * node is online, so a phonebook fetched less than 30 minutes ago is not
 * meaningfully stale; this caps the worst case at two fetches per hour per
 * node, after the first partial one, and at four when each of them is followed
 * by one for another member's key ({@link AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS}).
 * A fetch is one full phonebook, or up to {@link AGENTS_PHONEBOOK_FETCH_MAX_PEERS}
 * in the first look for a key that the Cores do not have.
 */
export const AGENTS_PHONEBOOK_FETCH_COOLDOWN_MS = 30 * 60_000;
/**
 * Spacing after a fetch that reached peers but obtained nothing, or only part
 * of a phonebook that left a wanted owner or wallet unresolved: overloaded
 * Cores answer in part, and the share that asked for its graph's owner cannot
 * wait half an hour for the next try. Only the first partial fetch in a row
 * is spaced this way: partial answers that repeat come from Cores that stay
 * overloaded, and each full fetch adds to their load.
 */
export const AGENTS_PHONEBOOK_FETCH_FAILURE_COOLDOWN_MS = 10 * 60_000;
/**
 * Spacing after which one more fetch may start within a cooldown, for an
 * encryption key that the last fetch did not look for: a share to another
 * member need not wait for the rest of it. One such fetch per cooldown; it
 * starts a cooldown of its own.
 */
export const AGENTS_PHONEBOOK_NEW_KEY_SPACING_MS = 60_000;
/** Wall-clock budget one fetch shares across every peer it tries. */
export const AGENTS_PHONEBOOK_FETCH_BUDGET_MS = 120_000;
/** Peers one fetch may transfer from. */
export const AGENTS_PHONEBOOK_FETCH_MAX_PEERS = 3;
/** Connected peers one fetch may examine (admission and protocol checks). */
export const AGENTS_PHONEBOOK_FETCH_MAX_CANDIDATES = 8;
/**
 * How long a graph stops asking after a complete Core phonebook did not
 * contain its curator. Fetching the same phonebook again cannot add a profile
 * that live gossip has not already delivered.
 */
export const AGENTS_PHONEBOOK_CURATOR_MISS_SUPPRESSION_MS = 6 * 60 * 60_000;
/**
 * Triples a known Core's complete answer must carry before it counts as the
 * network's phonebook: before it ends the peer walk or earns a graph the
 * miss suppression above. "Known Core" only means the peer advertises the
 * storage-ACK protocol, and a just-started Core, one with a reset store, or
 * one that does not sync `agents` answers a full scan as complete with no
 * rows, or with little more than its own profile. Base mainnet's phonebook
 * was 75,141 triples (about 39 per profile), so this is roughly 25 profiles.
 */
export const AGENTS_PHONEBOOK_MIN_NETWORK_TRIPLES = 1_000;
/** Re-check cadence while wanted graphs wait for a first usable peer. */
export const AGENTS_PHONEBOOK_NO_PEER_RETRY_MS = 30_000;
/**
 * Pause before a peer is asked again when this node's own sync scheduler
 * turned the request away (every slot busy, for example with a subscribe's
 * catch-up). The peer was not asked, so its answer is still to come.
 */
export const AGENTS_PHONEBOOK_LOCAL_DEFERRAL_RETRY_MS = 1_000;
/** Times one fetch asks again after such a refusal before it waits for the re-check. */
export const AGENTS_PHONEBOOK_LOCAL_DEFERRAL_MAX_RETRIES = 30;
/** No-peer re-checks one wait may use before waiting for the next trigger. */
export const AGENTS_PHONEBOOK_NO_PEER_MAX_RETRIES = 20;
/** Reuse window for an on-chain access-policy answer. */
export const AGENTS_PHONEBOOK_POLICY_VERDICT_TTL_MS = 30 * 60_000;
/** Bound for every per-graph map this module keeps. */
export const AGENTS_PHONEBOOK_STATE_MAX_ENTRIES = 1_024;
/**
 * New dials one catch-up connection-priming walk may attempt on a node in
 * on-demand mode. Such a node ends up holding every relay-advertising profile
 * (1,910 on Base mainnet in September 2026), and the unbounded walk dialled
 * 150-500 relay circuits per minute there, against about 6 per minute on an
 * Edge without the phonebook. Catch-up peers still come from admitted
 * connections and the curator tier.
 */
export const AGENTS_PHONEBOOK_PRIME_MAX_DIALS = 8;
