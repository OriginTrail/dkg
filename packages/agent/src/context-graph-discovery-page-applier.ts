// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import type { ChainAdapter, ContextGraphOnChain } from '@origintrail-official/dkg-chain';
import { contextGraphOnChainIdBindingQuery, CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, contextGraphMetadataHomeGraph } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ContextGraphDiscoveryMetadata, ContextGraphSub } from './dkg-agent-types.js';
import { conflictsWithOwnedContextGraphBinding, resolveDiscoveredContextGraphBinding } from './context-graph-chain-discovery-binding.js';
import { replaceContextGraphMetadataFact } from './context-graph-metadata-fact.js';

interface ContextGraphDiscoveryPagePorts {
  chain: ChainAdapter;
  store: TripleStore;
  knownSubscriptions: Iterable<readonly [string, Pick<ContextGraphSub, 'onChainHash'>]>;
  currentOnChainId(contextGraphId: string): string | undefined;
  defaultAgentAddress(): string | undefined;
  nodeRole(): string;
  record(contextGraphId: string, metadata: ContextGraphDiscoveryMetadata, options: { trackSyncScope: false }): Promise<unknown>;
  markDirty(contextGraphId: string): void;
  info(message: string): void;
  warn(message: string): void;
}

/**
 * One discovery pass's durable local application boundary. Scanning and cursor
 * acknowledgement stay with the caller: apply must finish before a page is
 * acknowledged, and a durable RDF binding never skips a failed subscription
 * write on replay. No new queue or background work is introduced.
 */
export class ContextGraphDiscoveryPageApplier {
  private readonly knownNameHashes = new Set<string>();
  private discoveredCount = 0;

  constructor(private readonly ports: ContextGraphDiscoveryPagePorts) {
    for (const [localId, sub] of ports.knownSubscriptions) {
      if (sub.onChainHash && ethers.isHexString(sub.onChainHash, 32)) this.knownNameHashes.add(sub.onChainHash.toLowerCase());
      this.knownNameHashes.add(ethers.keccak256(ethers.toUtf8Bytes(localId)).toLowerCase());
    }
  }

  get discovered(): number { return this.discoveredCount; }

  private async readDurableContextGraphOnChainId(contextGraphId: string): Promise<string | null> {
    const result = await this.ports.store.query(contextGraphOnChainIdBindingQuery(contextGraphId), {
      source: 'agent.contextGraph.chainDiscovery.durableOnChainId',
    });
    if (result.type !== 'bindings' || result.bindings.length === 0) return null;
    const value = result.bindings[0]?.['id'];
    return typeof value === 'string' ? value.replace(/^"|"$/g, '') : null;
  }

  async apply(contextGraphs: readonly ContextGraphOnChain[]): Promise<void> {
    for (const p of contextGraphs) {
      const binding = await resolveDiscoveredContextGraphBinding(this.ports.chain, p);
      const registryNameHash = binding.registryNameHash;

      if (binding.kind === 'unrevealed') {
        // Hash-only entry (metadata not revealed) — record for dedup but don't
        // subscribe to gossip topics since hash-keyed topics are unusable.
        if (registryNameHash && this.knownNameHashes.has(registryNameHash)) continue;
        this.ports.info(`Noted unresolved on-chain context graph ${p.contextGraphId.slice(0, 16)}… (no metadata)`);
        if (registryNameHash) this.knownNameHashes.add(registryNameHash);
        continue;
      }

      if (binding.kind === 'skipped') {
        this.ports.warn(binding.warning);
        if (binding.rememberNameHash && registryNameHash) this.knownNameHashes.add(registryNameHash);
        continue;
      }

      // Curated CGs (accessPolicy=1) must not silently land in non-participants' lists.
      // We can't query the V10 ContextGraphs participant set from a NameRegistry event alone,
      // so apply the strict default: only catalogue when this node's wallet matches
      // `creator` (the address that called claimName). Real participants will have the CG
      // surfaced through manual subscribe / catch-up triggered by their curator.
      if (Number(p.accessPolicy) === 1) {
        const defaultAgentAddress = this.ports.defaultAgentAddress();
        const isCurator = !!defaultAgentAddress
          && typeof p.creator === 'string'
          && p.creator.toLowerCase() === defaultAgentAddress.toLowerCase();
        if (!isCurator) {
          this.ports.info(`Skipping private chain entry "${p.name}" (${p.contextGraphId.slice(0, 16)}…) — not curator`);
          if (registryNameHash) this.knownNameHashes.add(registryNameHash);
          continue;
        }
      }

      const durableOnChainId = await this.readDurableContextGraphOnChainId(binding.name);
      const currentOnChainId = this.ports.currentOnChainId(binding.name);
      if (conflictsWithOwnedContextGraphBinding(currentOnChainId, binding.onChainId)) {
        this.ports.warn(`Ignoring chain discovery for "${binding.name}" slot ${binding.onChainId}: `
          + `the local identity already owns slot ${currentOnChainId}`);
        continue;
      }

      if (durableOnChainId === binding.onChainId) {
        // A previous attempt may have committed the reconstructible RDF
        // binding but failed the active/core subscription write before page
        // acknowledgement. Rebuild/flush the active row on replay instead of
        // letting the durable binding fast-path skip that write forever.
        await this.ports.record(binding.name, {
          name: binding.name, creator: p.creator,
          onChainId: binding.onChainId,
          ...(registryNameHash ? { onChainHash: registryNameHash } : {}),
        }, { trackSyncScope: false });
        if (registryNameHash) this.knownNameHashes.add(registryNameHash);
        continue;
      }

      // The publisher resolves this reconstructible binding from RDF.
      // Write its public/private metadata home before catalogue persistence
      // and page acknowledgement, so a failed durable row can be replayed.
      await replaceContextGraphMetadataFact(this.ports.store, binding.name, {
        predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
        object: `"${binding.onChainId}"`,
        graphs: [contextGraphMetadataHomeGraph(binding.name, { curated: Number(p.accessPolicy) === 1 })],
      });

      await this.ports.record(binding.name, {
        name: binding.name, creator: p.creator,
        onChainId: binding.onChainId,
        ...(registryNameHash ? { onChainHash: registryNameHash } : {}),
      }, { trackSyncScope: false });
      this.ports.markDirty(binding.name);
      const roleOutcome = this.ports.nodeRole() === 'core'
        ? 'auto-subscribed for core ACK hosting'
        : 'catalogued (not subscribed)';
      this.ports.info(`Discovered on-chain context graph "${binding.name}" (${binding.onChainId}) — ${roleOutcome}`);
      if (registryNameHash) this.knownNameHashes.add(registryNameHash);
      this.discoveredCount++;
    }
  }
}
