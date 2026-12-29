// SPDX-License-Identifier: Apache-2.0
import type { Block, Contract, JsonRpcProvider } from 'ethers';
import type { ContextGraphAuthorityReadOptions } from './chain-adapter.js';
import type { ChainEventLogAuthoritySource } from './chain-event-log-binding.js';
import { contextGraphAuthorityAnchorUnavailableV1 } from './context-graph-authority-index-errors.js';
import type { ContextGraphAuthorityIndexCompletedProjection, ContextGraphAuthorityIndexProjection } from './context-graph-authority-index-projection.js';
import { contextGraphFinalizedNameAbsenceAnchorHoldsV1 } from './evm-context-graph-authority-retained.js';
import { resolveEvmFinalityAnchorWithHeadV1 } from './evm-finality-anchor.js';
import type { ReadOpts } from './rpc-failover-client.js';
import { withRpcUsageConsumer } from './rpc-usage.js';

/** An endpoint failed to read a block for the check of a fresh fold. `cause` is its own error. */
export class NameCheckEndpointError extends Error {}

/**
 * When a read may be given an answer some of its targets are absent from. One
 * policy for both places such an answer can come from, so that they cannot
 * drift apart: the projection the cache retained, and the log fold a refresh
 * has just produced and fenced.
 */
export interface IncompleteAdmissionV1 {
  /** A retained projection: the cache's `validateIncomplete`. */
  readonly retained: (
    projection: ContextGraphAuthorityIndexProjection,
    served: Readonly<{ withinTick: boolean }>,
  ) => Promise<boolean | 'anchor-checked'>;
  /** A fold of the node's own log that the refresh produced for this read, on the endpoint that would scan next. */
  readonly freshLogFold: (
    projection: ContextGraphAuthorityIndexCompletedProjection, provider: JsonRpcProvider,
  ) => boolean | Promise<boolean>;
}

interface NameAbsenceDependencies {
  readonly currentSource: () => ChainEventLogAuthoritySource | undefined;
  readonly contextGraphStorage: () => Contract;
  readonly finalityConfirmations: () => number;
  readonly readTipProvider: <T>(
    label: string, read: (provider: JsonRpcProvider) => Promise<T>, options?: ReadOpts,
  ) => Promise<T>;
  readonly readBlock: (
    provider: JsonRpcProvider, block: number | 'latest', operation: string, signal?: AbortSignal,
  ) => Promise<Block | null>;
  readonly readNewestGraph: (
    provider: JsonRpcProvider, storage: Contract, operation: string, signal?: AbortSignal,
  ) => Promise<unknown>;
}

/**
 * The absence rule, for the retained projection and for a fresh fold alike.
 *
 * An absent name binding is reusable only while the chain itself says that
 * nothing was registered since. A bounded caller may instead use the chain
 * event log's generation fence: its tick/freshness contract bounds staleness,
 * and a moved local generation declines to the provider path. It also takes the
 * absence from a provider scan still inside its tick, which is fresher than any
 * fold. This keeps repeatable query/sync authorization available while a single
 * endpoint is saturated, and off the provider between ticks, without weakening
 * mutation/key gates.
 *
 * The same rule decides the fold a refresh has just produced. For a bounded
 * read the fold is as old as the tick's last committed pass, inside the
 * anchor's freshness rules: the staleness it accepts for every other answer.
 *
 * WHAT A LIVE READ ASKS. `ContextGraphStorage` numbers its graphs one after the
 * other, and gives a graph its name only when it creates it. So a projection
 * that holds the graphs 1 to N has every name there is as long as
 *
 *  - the newest graph at the chain's head is still number N, and
 *  - the block the projection is anchored at is still on the chain. A reorg can
 *    give number N to another name.
 *
 * Both are asked at the same time, for every check anew. They can only confirm
 * an absence. A gap in the numbers, another number or hash, or a number that
 * can't be read all lead to the comparison and the scan that decided before. So
 * does a read of several names of which one is registered.
 *
 * An endpoint that can't read the block fails the read, or hands it to the next
 * endpoint, at once: the comparison would only ask it for a block again.
 */
export function createNameAbsenceAdmissionV1(dependencies: NameAbsenceDependencies) {
  const nothingRegisteredSince = async (
    projection: ContextGraphAuthorityIndexCompletedProjection,
    nameHashes: readonly string[],
    operationLabel: string,
    signal: AbortSignal | undefined,
    on: <T>(read: (provider: JsonRpcProvider) => Promise<T>) => Promise<T>,
  ): Promise<boolean> => {
    // A graph that is there has members and settings that may have changed, and a
    // confirmed absence says nothing about them.
    if (projection.view.statesByNameHashes(nameHashes).size > 0) return false;
    const graphs = projection.view.graphCountWithoutGap();
    if (graphs === undefined) return false;
    /** Whether the endpoint asked last failed to read a block. */
    let blockFailed = false;
    try {
      const storage = dependencies.contextGraphStorage();
      if ((await storage.getAddress()).toLowerCase() !== projection.contractAddress.toLowerCase()) return false;
      return await on(async (provider) => {
        // `async`, so that a read refused before its request leaves the other one with an owner.
        const [newest, anchor] = await Promise.allSettled([
          withRpcUsageConsumer('authorityProjection.absentNameHead', async () => dependencies.readNewestGraph(
            provider, storage, `${operationLabel} absent-name newest graph`, signal,
          )),
          withRpcUsageConsumer('authorityProjection.absentNameAnchor', async () => dependencies.readBlock(
            provider, projection.finalized.number, `${operationLabel} absent-name projection block`, signal,
          )),
        ]);
        blockFailed = anchor.status === 'rejected';
        if (anchor.status === 'rejected') throw anchor.reason;
        if (newest.status === 'rejected') throw newest.reason;
        return newest.value === graphs
          && anchor.value?.hash?.toLowerCase() === projection.finalized.hash.toLowerCase();
      });
    } catch (error) {
      if (blockFailed) throw error;
      return false;
    } finally {
      signal?.throwIfAborted();
    }
  };

  return (
    operationLabel: string,
    options: ContextGraphAuthorityReadOptions,
    nameHashes: readonly string[],
    onConfirmedByChain: () => void,
  ): IncompleteAdmissionV1 => Object.freeze({
    retained: async (
      cached: ContextGraphAuthorityIndexProjection, served: Readonly<{ withinTick: boolean }>,
    ): Promise<boolean | 'anchor-checked'> => {
      let confirmed = false;
      const holds = await contextGraphFinalizedNameAbsenceAnchorHoldsV1(cached, options, {
        currentSource: dependencies.currentSource(),
        contractAddress: await dependencies.contextGraphStorage().getAddress(),
        withinTick: served.withinTick,
        nothingRegisteredSince: async () => {
          confirmed = await nothingRegisteredSince(cached, nameHashes, operationLabel, options.signal, (read) => dependencies.readTipProvider(
            `${operationLabel} absent-name check`, read, { signal: options.signal },
          ));
          if (confirmed) onConfirmedByChain();
          return confirmed;
        },
        readCurrentFinalized: async () => (await dependencies.readTipProvider(
          `${operationLabel} absent-name finality`,
          (provider) => resolveEvmFinalityAnchorWithHeadV1({
            finalityConfirmations: dependencies.finalityConfirmations(),
            readHead: () => withRpcUsageConsumer(
              'authorityProjection.absentNameHead',
              () => dependencies.readBlock(provider, 'latest', `${operationLabel} absent-name chain head`, options.signal),
            ),
            readBlockAt: (blockNumber) => withRpcUsageConsumer(
              'authorityProjection.absentNameAnchor',
              () => dependencies.readBlock(provider, blockNumber, `${operationLabel} absent-name anchor block ${blockNumber}`, options.signal),
            ),
            unavailable: contextGraphAuthorityAnchorUnavailableV1,
          }),
          { signal: options.signal },
        )).finalized,
      });
      return confirmed ? 'anchor-checked' : holds;
    },
    freshLogFold: async (fold: ContextGraphAuthorityIndexCompletedProjection, provider: JsonRpcProvider) => {
      if (options.freshness === 'bounded') return true;
      const confirmed = await nothingRegisteredSince(
        fold, nameHashes, operationLabel, options.signal, (read) => read(provider),
      ).catch((cause: unknown) => { throw new NameCheckEndpointError('Endpoint failed the name check', { cause }); });
      if (confirmed) onConfirmedByChain();
      return confirmed;
    },
  });
}

/**
 * Options for a read whose absent names the chain itself may confirm. An endpoint
 * that did so is alive, whatever the projection was made of, so such an answer is
 * reported as `scan`. Its age stays the age of the data. A `stale-cache` answer
 * still says that a refresh failed.
 */
export function reportConfirmedByChainV1(options: ContextGraphAuthorityReadOptions): Readonly<{
  options: ContextGraphAuthorityReadOptions;
  onConfirmed: () => void;
}> {
  const report = options.onContextGraphAuthorityProjectionServed;
  let confirmed = false;
  return {
    onConfirmed: () => { confirmed = true; },
    options: report === undefined ? options : {
      ...options,
      onContextGraphAuthorityProjectionServed: (served) => report(
        confirmed && served.source !== 'stale-cache' ? Object.freeze({ ...served, source: 'scan' as const }) : served,
      ),
    },
  };
}
