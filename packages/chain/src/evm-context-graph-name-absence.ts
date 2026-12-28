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
 * an absence. A gap in the numbers, another number or hash, no such view, an
 * error or a time-out all lead to the comparison and the scan that decided
 * before.
 */
export function createNameAbsenceAdmissionV1(dependencies: NameAbsenceDependencies) {
  const confirmOn = async (
    provider: JsonRpcProvider,
    projection: ContextGraphAuthorityIndexCompletedProjection,
    storage: Contract,
    graphs: bigint,
    operationLabel: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    const [newest, anchor] = await Promise.all([
      withRpcUsageConsumer('authorityProjection.absentNameHead', () => dependencies.readNewestGraph(
        provider, storage, `${operationLabel} absent-name newest graph`, signal,
      )),
      withRpcUsageConsumer('authorityProjection.absentNameAnchor', () => dependencies.readBlock(
        provider, projection.finalized.number, `${operationLabel} absent-name projection block`, signal,
      )),
    ]);
    return newest === graphs && anchor?.hash?.toLowerCase() === projection.finalized.hash.toLowerCase();
  };

  /** Never throws for the chain's sake: whatever is not a clear yes is a no. */
  const nothingRegisteredSince = async (
    projection: ContextGraphAuthorityIndexCompletedProjection,
    operationLabel: string,
    signal: AbortSignal | undefined,
    on: <T>(read: (provider: JsonRpcProvider) => Promise<T>) => Promise<T>,
  ): Promise<boolean> => {
    const graphs = projection.view.graphCountWithoutGap();
    if (graphs === undefined) return false;
    try {
      const storage = dependencies.contextGraphStorage();
      if ((await storage.getAddress()).toLowerCase() !== projection.contractAddress.toLowerCase()) return false;
      return await on((provider) => confirmOn(provider, projection, storage, graphs, operationLabel, signal));
    } catch {
      return false;
    } finally {
      signal?.throwIfAborted();
    }
  };

  return (operationLabel: string, options: ContextGraphAuthorityReadOptions): IncompleteAdmissionV1 => Object.freeze({
    retained: async (
      cached: ContextGraphAuthorityIndexProjection, served: Readonly<{ withinTick: boolean }>,
    ): Promise<boolean | 'anchor-checked'> => {
      let confirmed = false;
      const holds = await contextGraphFinalizedNameAbsenceAnchorHoldsV1(cached, options, {
        currentSource: dependencies.currentSource(),
        contractAddress: await dependencies.contextGraphStorage().getAddress(),
        withinTick: served.withinTick,
        nothingRegisteredSince: async () => {
          confirmed = await nothingRegisteredSince(cached, operationLabel, options.signal, (read) => dependencies.readTipProvider(
            `${operationLabel} absent-name check`, read, { signal: options.signal },
          ));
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
    freshLogFold: (fold: ContextGraphAuthorityIndexCompletedProjection, provider: JsonRpcProvider) => (
      options.freshness === 'bounded'
        || nothingRegisteredSince(fold, operationLabel, options.signal, (read) => read(provider))
    ),
  });
}
