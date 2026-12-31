// SPDX-License-Identifier: Apache-2.0

/**
 * Lends a publisher event lane the ONE log's conservative upper bound, so that
 * a scan of blocks the ONE log holds needs neither the chain head nor the logs
 * from an endpoint.
 *
 * Every uncertainty returns `undefined`; the lane runner then performs its
 * original live head read. The exact contract handle, address, topics and
 * binding generation are fenced across each await, so a Hub rotation or a
 * runtime rebuild cannot lend a retired generation's horizon.
 *
 * The two ContextGraphStorage lanes are fenced on that contract;
 * `KnowledgeAssetUpdated` on DKGKnowledgeAssets, whose rows the log indexes in
 * its `knowledge-asset` family.
 *
 * Context Graph discovery asks for two events in one scan: `NameClaimed` of the
 * ContextGraphNameRegistry, and `ContextGraphCreated`. The log does not index
 * the registry, so a Hub that binds one keeps the live scan for both. The
 * registry is archived, though, and where the Hub binds none `listenForEvents`
 * has no contract to read `NameClaimed` from: the pair is `ContextGraphCreated`
 * alone, for as long as the Hub bindings that say so stand.
 */

import type { Contract } from 'ethers';

import type { EventScanHorizonLease } from './chain-adapter.js';
import type {
  ChainEventLogBinding,
  ChainEventLogEventScanFreshness,
  ChainEventLogIndexedEventType,
} from './chain-event-log-binding.js';
import type { ContractCache } from './evm-adapter-types.js';

/** What the lease reads of the adapter's current state. Nothing here sends a request. */
export interface EvmEventScanHorizonLeasePorts {
  /** Whether the Hub bindings are resolved, so that a missing one means "not bound". */
  isInitialized(): boolean;
  contracts(): Pick<
    ContractCache,
    'contextGraphNameRegistry' | 'contextGraphStorage' | 'knowledgeAssetStorage'
  >;
  /** Moves with every Hub change the adapter observes. */
  hubBindingGeneration(): number;
  /** The log's binding; its object identity is its generation. */
  chainEventLog(): ChainEventLogBinding | undefined;
}

/**
 * How recent the log must be to lend its horizon to Context Graph discovery.
 *
 * Without a lease the lane scans to the live head, so a new graph is noticed
 * within one 12 s poll. A horizon is as old as the last pass of the index loop,
 * and that age comes on top. A quiet loop at the default 6 s interval passes
 * about every 12 s, so 15 s lets nearly all its polls through while the loop's
 * own requests take less than a second. Polls that find the log older, because
 * its endpoint is slow, an operator slowed the loop down or it stopped, scan
 * live as they did before.
 */
const DISCOVERY_FRESHNESS: ChainEventLogEventScanFreshness = Object.freeze({ maxHeadAgeMs: 15_000 });

/** The events `listenForEvents` reads from the ContextGraphNameRegistry only. */
const NAME_REGISTRY_EVENTS: ReadonlySet<string> = new Set(['NameClaimed', 'ContextGraphNameClaimed']);

function indexedEventType(eventType: string | undefined): ChainEventLogIndexedEventType | undefined {
  return eventType === 'ContextGraphCreated'
    || eventType === 'KnowledgeAssetRegisteredToContextGraph'
    || eventType === 'KnowledgeAssetUpdated'
    ? eventType
    : undefined;
}

export async function acquireEvmEventScanHorizonLease(
  ports: EvmEventScanHorizonLeasePorts,
  eventTypes: readonly string[],
): Promise<EventScanHorizonLease | undefined> {
  const [soleType, ...otherTypes] = eventTypes.filter((type) => !NAME_REGISTRY_EVENTS.has(type));
  const eventType = otherTypes.length === 0 ? indexedEventType(soleType) : undefined;
  if (eventType === undefined) return undefined;

  // Whatever else is in the set belongs to the registry. A registry that the
  // Hub binds from now on shows in the generation first: its handle comes only
  // with the next initialization.
  const asksForRegistryEvents = eventTypes.length > 1;
  const hubGeneration = ports.hubBindingGeneration();
  const registryIsUnbound = (): boolean => !asksForRegistryEvents || (
    ports.isInitialized()
    && ports.contracts().contextGraphNameRegistry === undefined
    && ports.hubBindingGeneration() === hubGeneration
  );
  const currentContract = (): Contract | undefined => (
    eventType === 'KnowledgeAssetUpdated'
      ? ports.contracts().knowledgeAssetStorage
      : ports.contracts().contextGraphStorage
  );
  const binding = ports.chainEventLog();
  const readLease = binding?.readEventScanLease;
  const contract = currentContract();
  if (
    binding === undefined
    || readLease === undefined
    || contract === undefined
    || !registryIsUnbound()
  ) return undefined;
  const bindingsStand = (): boolean => ports.chainEventLog() === binding
    && currentContract() === contract
    && registryIsUnbound();

  try {
    const address = (await contract.getAddress()).toLowerCase();
    const topic0 = contract.interface.getEvent(eventType)?.topicHash.toLowerCase();
    if (topic0 === undefined) return undefined;

    const logLease = await readLease.call(
      binding,
      eventType === 'KnowledgeAssetUpdated'
        ? { eventType, knowledgeAssetStorageAddress: address, topic0 }
        : { eventType, contextGraphStorageAddress: address, topic0 },
      eventType === 'ContextGraphCreated' ? DISCOVERY_FRESHNESS : undefined,
    );
    if (
      logLease === undefined
      || !bindingsStand()
      || !Number.isSafeInteger(logLease.throughBlockNumber)
      || logLease.throughBlockNumber < 0
    ) return undefined;

    const contractGenerationHolds = async (): Promise<boolean> => {
      if (!bindingsStand()) return false;
      try {
        const currentAddress = (await contract.getAddress()).toLowerCase();
        const currentTopic0 = contract.interface.getEvent(eventType)?.topicHash.toLowerCase();
        return bindingsStand() && currentAddress === address && currentTopic0 === topic0;
      } catch {
        return false;
      }
    };
    if (!await contractGenerationHolds()) return undefined;

    return Object.freeze({
      throughBlockNumber: logLease.throughBlockNumber,
      coveredFromBlock: logLease.coveredFromBlock,
      blocksBehindHead: logLease.blocksBehindHead,
      holds: async (): Promise<boolean> => {
        if (!await contractGenerationHolds()) return false;
        if (!await logLease.holds()) return false;
        return contractGenerationHolds();
      },
    });
  } catch {
    return undefined;
  }
}
