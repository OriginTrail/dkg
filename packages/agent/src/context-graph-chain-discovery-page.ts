import type { ChainAdapter, ContextGraphOnChain } from '@origintrail-official/dkg-chain';
import {
  contextGraphOnChainIdBindingQuery, CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
  contextGraphMetadataHomeGraph,
} from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import {
  conflictsWithOwnedContextGraphBinding, resolveDiscoveredContextGraphBinding,
} from './context-graph-chain-discovery-binding.js';
import { replaceContextGraphMetadataFact } from './context-graph-metadata-fact.js';

interface PageApplication {
  chain: ChainAdapter;
  store: TripleStore;
  knownNameHashes: Set<string>;
  defaultAgentAddress?: string;
  nodeRole: 'core' | 'edge';
  currentOnChainId(name: string): string | undefined;
  record(name: string, metadata: { name: string; onChainId: string; onChainHash?: string }): Promise<unknown>;
  markDirty(name: string): void;
  info(message: string): void;
  warn(message: string): void;
}

/** Apply durable bindings before local subscription state. The caller owns page acknowledgement. */
export async function applyOnChainContextGraphPage(
  deps: PageApplication,
  contextGraphs: readonly ContextGraphOnChain[],
): Promise<number> {
  const readDurableContextGraphOnChainId = async (contextGraphId: string): Promise<string | null> => {
    const result = await deps.store.query(
      contextGraphOnChainIdBindingQuery(contextGraphId),
      { source: 'agent.contextGraph.chainDiscovery.durableOnChainId' },
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return null;
    const value = result.bindings[0]?.['id'];
    return typeof value === 'string' ? value.replace(/^"|"$/g, '') : null;
  };

  let discovered = 0;
  for (const p of contextGraphs) {
    const binding = await resolveDiscoveredContextGraphBinding(deps.chain, p);
    const registryNameHash = binding.registryNameHash;

    if (binding.kind === 'unrevealed') {
      // Hash-only entry (metadata not revealed) — record for dedup but don't
      // subscribe to gossip topics since hash-keyed topics are unusable.
      if (registryNameHash && deps.knownNameHashes.has(registryNameHash)) continue;
      deps.info(`Noted unresolved on-chain context graph ${p.contextGraphId.slice(0, 16)}… (no metadata)`);
      if (registryNameHash) deps.knownNameHashes.add(registryNameHash);
      continue;
    }

    if (binding.kind === 'skipped') {
      deps.warn(binding.warning);
      if (binding.rememberNameHash && registryNameHash) deps.knownNameHashes.add(registryNameHash);
      continue;
    }

    // Curated CGs (accessPolicy=1) must not silently land in non-participants' lists.
    // We can't query the V10 ContextGraphs participant set from a NameRegistry event alone,
    // so apply the strict default: only catalogue when this node's wallet matches
    // `creator` (the address that called claimName). Real participants will have the CG
    // surfaced through manual subscribe / catch-up triggered by their curator.
    if (Number(p.accessPolicy) === 1) {
      const isCurator = !!deps.defaultAgentAddress
        && typeof p.creator === 'string'
        && p.creator.toLowerCase() === deps.defaultAgentAddress.toLowerCase();
      if (!isCurator) {
        deps.info(`Skipping private chain entry "${p.name}" (${p.contextGraphId.slice(0, 16)}…) — not curator`);
        if (registryNameHash) deps.knownNameHashes.add(registryNameHash);
        continue;
      }
    }

    const durableOnChainId = await readDurableContextGraphOnChainId(binding.name);
    const currentOnChainId = deps.currentOnChainId(binding.name);
    if (conflictsWithOwnedContextGraphBinding(currentOnChainId, binding.onChainId)) {
      deps.warn(`Ignoring chain discovery for "${binding.name}" slot ${binding.onChainId}: `
        + `the local identity already owns slot ${currentOnChainId}`);
      continue;
    }

    if (durableOnChainId === binding.onChainId) {
      // A previous attempt may have committed the reconstructible RDF
      // binding but failed the active/core subscription write before page
      // acknowledgement. Rebuild/flush the active row on replay instead of
      // letting the durable binding fast-path skip that write forever.
      await deps.record(binding.name, {
        name: binding.name,
        onChainId: binding.onChainId,
        ...(registryNameHash ? { onChainHash: registryNameHash } : {}),
      });
      if (registryNameHash) deps.knownNameHashes.add(registryNameHash);
      continue;
    }

    // The publisher resolves this reconstructible binding from RDF.
    // Write its public/private metadata home before catalogue persistence
    // and page acknowledgement, so a failed durable row can be replayed.
    await replaceContextGraphMetadataFact(deps.store, binding.name, {
      predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
      object: `"${binding.onChainId}"`,
      graphs: [contextGraphMetadataHomeGraph(binding.name, { curated: Number(p.accessPolicy) === 1 })],
    });

    await deps.record(binding.name, {
      name: binding.name,
      onChainId: binding.onChainId,
      ...(registryNameHash ? { onChainHash: registryNameHash } : {}),
    });
    deps.markDirty(binding.name);
    const roleOutcome = deps.nodeRole === 'core'
      ? 'auto-subscribed for core ACK hosting'
      : 'catalogued (not subscribed)';
    deps.info(`Discovered on-chain context graph "${binding.name}" (${binding.onChainId}) — ${roleOutcome}`);
    if (registryNameHash) deps.knownNameHashes.add(registryNameHash);
    discovered++;
  }
  return discovered;
}
