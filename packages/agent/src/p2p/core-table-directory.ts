/**
 * The publish chain's sharding table, mapped to the peers that answer for its
 * identities. The chain lists identities, not peer ids, so each member's peer
 * comes from the strongest evidence we hold, in this order: the publisher
 * itself; a peer whose earlier StorageACK verified for that identity; the
 * agents phonebook, whose profile address maps to that identity on chain.
 * A phonebook peer is only a peer to try: it never excludes one, and its ACK is verified like any other.
 */

import { resolveWithinAbort } from '@origintrail-official/dkg-core';

export interface CoreTableNode {
  readonly identityId: bigint;
  readonly stake: bigint;
}

export type CoreTablePeerSource = 'self' | 'ack' | 'phonebook';

export interface CoreTableMember {
  readonly identityId: bigint;
  readonly stake: bigint;
  /** Position by stake, strongest first. */
  readonly stakeRank: number;
  readonly peerId?: string;
  readonly source?: CoreTablePeerSource;
  readonly alternatives?: readonly string[];
}

export interface CoreTableSnapshot {
  readonly members: readonly CoreTableMember[];
  /** True when this snapshot read the chain instead of the cache. */
  readonly fresh: boolean;
}

export interface CoreProfileHint {
  readonly peerId: string;
  readonly agentAddress: string;
}

/** Exact store ordering key, before local deduplication or per-peer date sorting. */
export type CoreProfileCursor = readonly [seen: string, peer: string, address: string, stamp: string];

export interface CoreTableDirectoryPorts {
  /** Read the table; `fresh` bypasses chain-side caches. */
  readTable(fresh: boolean): Promise<readonly CoreTableNode[]>;
  /** Core profiles from the agents phonebook, newest first. */
  findCoreProfiles(limit: number, after: CoreProfileCursor | undefined, signal?: AbortSignal): Promise<{
    profiles: readonly CoreProfileHint[];
    next?: CoreProfileCursor;
  }>;
  /** 0n when the address holds no identity. */
  identityIdForAddress?(address: string): Promise<bigint>;
  /** The publisher's own identity, 0n for none. */
  selfIdentityId(): Promise<bigint>;
  readonly selfPeerId: string;
  now?(): number;
}

export const CORE_TABLE_CACHE_MS = 60_000;
export const CORE_TABLE_ADDRESS_CACHE_MS = 30 * 60_000;
/** Chain lookups for addresses not yet cached, per refresh. */
export const CORE_TABLE_LOOKUPS_PER_REFRESH = 32;
const LOOKUP_CONCURRENCY = 4;
const MAX_REMEMBERED = 1024;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K);
}

function rankByStake(nodes: readonly CoreTableNode[]): CoreTableNode[] {
  const byIdentity = new Map<bigint, CoreTableNode>();
  for (const node of nodes) if (node.identityId > 0n && !byIdentity.has(node.identityId)) byIdentity.set(node.identityId, node);
  return [...byIdentity.values()].sort((a, b) => (a.stake === b.stake
    ? (a.identityId < b.identityId ? -1 : 1)
    : (a.stake > b.stake ? -1 : 1)));
}

export class CoreTableDirectory {
  private cached?: { nodes: readonly CoreTableNode[]; readAt: number };
  private reading?: Promise<readonly CoreTableNode[]>;
  /** identity → peer, per chain, from ACKs whose signer verified for that identity. */
  private readonly ackPeers = new Map<bigint, string>();
  private readonly phonebookPeers = new Map<bigint, string[]>();
  private readonly addressIdentity = new Map<string, { identityId: bigint; at: number }>();
  private profileCursor?: CoreProfileCursor;
  private readonly routeCursor = new Map<bigint, number>();
  private selfIdentity?: { identityId: bigint; at: number };

  constructor(private readonly ports: CoreTableDirectoryPorts) {}

  private now(): number { return this.ports.now?.() ?? Date.now(); }

  /** Make the next snapshot read the chain; the old table stays as the fallback. */
  invalidate(): void { if (this.cached) this.cached = { ...this.cached, readAt: Number.NEGATIVE_INFINITY }; }

  /** Remember the peer whose ACK verified for `identityId`. */
  learnACK(identityId: bigint, peerId: string): void {
    if (identityId <= 0n || peerId.length === 0) return;
    for (const [identity, peer] of this.ackPeers) {
      if (peer === peerId && identity !== identityId) this.ackPeers.delete(identity);
    }
    remember(this.ackPeers, identityId, peerId);
  }

  /**
   * The table with each member's best-known peer. Reads the chain when asked
   * to or when the cached read is older than {@link CORE_TABLE_CACHE_MS}; a
   * failed read falls back to the last table read, and throws without one.
   */
  async snapshot(options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<CoreTableSnapshot> {
    options.signal?.throwIfAborted();
    const cached = this.cached;
    let fresh = options.fresh === true || !cached || this.now() - cached.readAt >= CORE_TABLE_CACHE_MS;
    let nodes = cached?.nodes ?? [];
    if (fresh) {
      try {
        const bypass = options.fresh === true || cached?.readAt === Number.NEGATIVE_INFINITY;
        const ranked = await resolveWithinAbort(() => this.read(bypass), options.signal);
        options.signal?.throwIfAborted();
        if (!ranked) throw new Error('Core table read cancelled');
        nodes = ranked;
      } catch (err) {
        if (!cached) throw err;
        fresh = false;
      }
    }
    options.signal?.throwIfAborted();
    const selfIdentity = await resolveWithinAbort(() => this.ownIdentity(), options.signal);
    options.signal?.throwIfAborted();
    const members = nodes.map((node, stakeRank): CoreTableMember => {
      const base = { identityId: node.identityId, stake: node.stake, stakeRank };
      if (selfIdentity === node.identityId) return { ...base, peerId: this.ports.selfPeerId, source: 'self' };
      const ackPeer = this.ackPeers.get(node.identityId);
      const profiles = this.phonebookPeers.get(node.identityId) ?? [];
      const peerId = ackPeer ?? profiles[0];
      if (!peerId) return base;
      const alternatives = profiles.filter(peer => peer !== peerId);
      return { ...base, peerId, source: ackPeer ? 'ack' : 'phonebook', ...(alternatives.length ? { alternatives } : {}) };
    });
    return { members, fresh };
  }

  private async read(bypassChainCache: boolean): Promise<readonly CoreTableNode[]> {
    if (!this.reading) {
      // A caller may stop waiting, but it cannot cancel another publisher's
      // refresh. Bound the shared work separately, including a hung RPC.
      const budget = new AbortController();
      const timer = setTimeout(() => budget.abort(), 15_000);
      this.reading = resolveWithinAbort(async () => {
        const nodes = await this.ports.readTable(bypassChainCache);
        budget.signal.throwIfAborted();
        const ranked = rankByStake(nodes);
        await this.refreshPhonebook(ranked, budget.signal);
        budget.signal.throwIfAborted();
        this.cached = { nodes: ranked, readAt: this.now() };
        return ranked;
      }, budget.signal).then(nodes => {
        if (!nodes) throw new Error('Core table refresh timed out');
        return nodes;
      }).finally(() => {
        clearTimeout(timer);
        this.reading = undefined;
      });
    }
    return this.reading;
  }

  /** A found identity is kept; "none" is asked again after the address cache period. */
  private async ownIdentity(): Promise<bigint | undefined> {
    const known = this.selfIdentity;
    if (known && (known.identityId > 0n || this.now() - known.at < CORE_TABLE_ADDRESS_CACHE_MS)) return known.identityId;
    try {
      this.selfIdentity = { identityId: await this.ports.selfIdentityId(), at: this.now() };
    } catch {
      return known?.identityId;
    }
    return this.selfIdentity.identityId;
  }

  /** Keep current routes even for previously verified identities that may change peers. */
  private async refreshPhonebook(nodes: readonly CoreTableNode[], signal?: AbortSignal): Promise<void> {
    const lookup = this.ports.identityIdForAddress?.bind(this.ports);
    if (!lookup) return;
    const members = new Set(nodes.map((node) => node.identityId));
    if (!members.size) return;
    // Even if every row needs a lookup, the page fits the chain budget.
    // Seek past the last raw row, even when that hint was a duplicate.
    const after = this.profileCursor;
    let page: Awaited<ReturnType<CoreTableDirectoryPorts['findCoreProfiles']>>;
    try {
      page = await this.ports.findCoreProfiles(CORE_TABLE_LOOKUPS_PER_REFRESH, after, signal);
    } catch {
      return;
    }
    const { profiles } = page;
    const now = this.now();
    const byAddress = new Set<string>();
    for (const profile of profiles) {
      if (!ADDRESS.test(profile.agentAddress) || profile.peerId.length === 0) continue;
      const address = profile.agentAddress.toLowerCase();
      byAddress.add(address);
    }
    const uncached = [...byAddress.keys()].filter((address) => {
      const cached = this.addressIdentity.get(address);
      return !cached || now - cached.at >= CORE_TABLE_ADDRESS_CACHE_MS;
    }).slice(0, CORE_TABLE_LOOKUPS_PER_REFRESH);
    for (let offset = 0; offset < uncached.length; offset += LOOKUP_CONCURRENCY) {
      signal?.throwIfAborted();
      await Promise.all(uncached.slice(offset, offset + LOOKUP_CONCURRENCY).map(async (address) => {
        try {
          const identityId = await lookup(address);
          if (!signal?.aborted) remember(this.addressIdentity, address, { identityId, at: now });
        } catch {
          // An unread address is tried again on the next refresh.
        }
      }));
    }
    signal?.throwIfAborted();
    const mapped = new Map<bigint, string[]>();
    for (const { agentAddress, peerId } of profiles) {
      const identityId = this.addressIdentity.get(agentAddress.toLowerCase())?.identityId;
      if (!peerId || !identityId || !members.has(identityId)) continue;
      const peers = mapped.get(identityId) ?? [];
      if (!peers.includes(peerId)) peers.push(peerId);
      mapped.set(identityId, peers);
    }
    for (const identity of this.phonebookPeers.keys()) if (!members.has(identity)) this.phonebookPeers.delete(identity);
    for (const [identityId, peers] of mapped) {
      const previous = this.phonebookPeers.get(identityId) ?? [];
      // Always try a route from this page, even when older pages filled
      // every slot. Rotate the alternatives on unusually large peer sets.
      const routes = [...new Set([...peers, ...previous])];
      if (routes.length <= 3) {
        remember(this.phonebookPeers, identityId, routes);
      } else {
        const alternatives = routes.slice(1);
        const cursor = (this.routeCursor.get(identityId) ?? 0) % alternatives.length;
        remember(this.phonebookPeers, identityId, [routes[0]!, alternatives[cursor]!, alternatives[(cursor + 1) % alternatives.length]!]);
        remember(this.routeCursor, identityId, cursor + 2);
      }
    }
    this.profileCursor = page.next;
  }
}
