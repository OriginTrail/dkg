// SPDX-License-Identifier: Apache-2.0
import { withDefaultStoreWorkPriority } from '@origintrail-official/dkg-storage';

/** A peer's agents are read again after this time. */
export const PEER_AGENTS_READ_AGAIN_MS = 60 * 60_000;
/** And after this time when the read failed or found none: a profile can arrive some minutes after the connection. */
export const PEER_AGENTS_RETRY_MS = 5 * 60_000;
/** Peers remembered. There is no read for one beyond that until another one is due to be read again. */
export const PEER_AGENTS_MAX_PEERS = 256;
const READ_TIMEOUT_MS = 30_000;
const NONE: ReadonlySet<string> = new Set();

/**
 * Which agents live on a peer, as far as this node's phonebook says.
 *
 * It answers at once with what it knows, and reads the phonebook in the
 * background, one peer after the other. An entry there can be wrong, so this
 * may change the order of questions and never what is accepted.
 */
export class VmRecoveryPeerAgents {
  private readonly known = new Map<string, { agents: ReadonlySet<string>; readAgainAt: number }>();
  private reads: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    now(): number; closed(): boolean; read(peerId: string, signal: AbortSignal): Promise<readonly string[]>;
  }) {}

  /** Addresses in lower case. */
  of(peerId: string): ReadonlySet<string> {
    const { now, closed, read } = this.options, known = this.known.get(peerId);
    if (known && now() < known.readAgainAt) return known.agents;
    if (!known && this.known.size >= PEER_AGENTS_MAX_PEERS) {
      for (const [other, { readAgainAt }] of this.known) if (now() >= readAgainAt) this.known.delete(other);
      if (this.known.size >= PEER_AGENTS_MAX_PEERS) return NONE;
    }
    const entry = { agents: known?.agents ?? NONE, readAgainAt: now() + PEER_AGENTS_READ_AGAIN_MS };
    this.known.set(peerId, entry);
    this.reads = this.reads.then(async () => {
      if (closed()) return;
      const agents = await withDefaultStoreWorkPriority('background', () => read(peerId, AbortSignal.timeout(READ_TIMEOUT_MS)));
      entry.agents = new Set(agents.map((address) => address.toLowerCase()));
      if (agents.length === 0) entry.readAgainAt = now() + PEER_AGENTS_RETRY_MS;
    }).catch(() => { entry.readAgainAt = now() + PEER_AGENTS_RETRY_MS; });
    return entry.agents;
  }
}
