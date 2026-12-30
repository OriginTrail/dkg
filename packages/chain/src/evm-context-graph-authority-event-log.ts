// SPDX-License-Identifier: Apache-2.0
import { ethers, type Contract } from 'ethers';
import type { ContextGraphAuthorityReadOptions } from './chain-adapter.js';
import type { ChainEventLogAuthoritySource } from './chain-event-log-binding.js';
import type { ChainIndexAuthorityAnchor } from './chain-index/index.js';
import type { ContextGraphAuthorityIndex } from './context-graph-authority-index.js';
import { contextGraphAuthorityIndexIdFromBigInt } from './context-graph-authority-index-id.js';
import { resolveContextGraphAuthorityIndexStaleMs, resolveContextGraphAuthorityIndexTickMs } from './context-graph-authority-index-projection.js';
import type { ContextGraphEventLogReadAuthority } from './context-graph-authority-index-reader.js';
import { reduceContextGraphAuthorityIndexPage } from './context-graph-authority-index-reducer.js';

/** Where a contract's history starts, as an earlier finalized read of this reader found it. */
export interface KnownAuthorityCoverageV1 {
  readonly contractAddress: string;
  readonly coverageFrom: number;
}

/** Most graphs whose answers are kept at a time. */
const MAX_KEPT_GRAPHS = 256;

/**
 * The answers of one position of the log. A graph with hundreds of member
 * changes takes tens of milliseconds to work out, and every query of it asks.
 * They go with the next commit of the log. Age, fork suspicion and coverage are
 * checked for every read, kept answer or not.
 */
export class EventLogReadAuthorityAnswersV1 {
  #position: Readonly<{ source: ChainEventLogAuthoritySource; coverageFrom: number; revision: number; lineage: string }> | undefined;
  readonly #answers = new Map<string, ContextGraphEventLogReadAuthority>();

  at(source: ChainEventLogAuthoritySource, coverageFrom: number, { revision, lineage }: ChainIndexAuthorityAnchor): Map<string, ContextGraphEventLogReadAuthority> {
    const held = this.#position;
    if (held === undefined || held.source !== source || held.coverageFrom !== coverageFrom
      || held.revision !== revision || held.lineage !== lineage) {
      this.#answers.clear();
      this.#position = { source, coverageFrom, revision, lineage };
    }
    return this.#answers;
  }

  keep(source: ChainEventLogAuthoritySource, coverageFrom: number, anchor: ChainIndexAuthorityAnchor, answer: ContextGraphEventLogReadAuthority): void {
    const answers = this.at(source, coverageFrom, anchor);
    if (answers.size >= MAX_KEPT_GRAPHS) answers.clear();
    answers.set(answer.contextGraphId, answer);
  }
}

export interface EventLogReadAuthorityInputV1 {
  readonly answers: EventLogReadAuthorityAnswersV1;
  readonly index: Pick<ContextGraphAuthorityIndex, 'projectionTickMs' | 'projectionsClearedAtMs'>;
  readonly requireContextGraphStorage: () => Contract;
  readonly finalityConfirmations: () => number;
  readonly currentSource: () => ChainEventLogAuthoritySource | undefined;
  readonly knownCoverage: () => KnownAuthorityCoverageV1 | undefined;
}

/**
 * Who may read one graph, from the node's own event log and nothing else.
 *
 * The retained projection answers for one tick after the head read it came
 * from, while a quiet scope ticks up to twice as slowly: between the two, a
 * query had to ask the chain although the log could still answer. This read
 * gives that answer under the rules of every other log reader. The source
 * decides on age (`min(max(3T, 15s), 5m)`), chain time, finality depth, fork
 * suspicion and coverage back to the contract's first block, and its fence
 * refuses rows that moved during the read.
 *
 * It never makes a chain request, so everything it needs must be known already:
 * the bound contract address and, from an earlier finalized read, the first
 * block of the contract. Only the events of the one graph are read, through
 * the store's index for them. `undefined` says nothing about the graph: the
 * caller asks the chain as before.
 *
 * - An operator may set `chain.indexTickMs` higher, which lets the log grow
 *   older than with the default. Queries don't follow it there.
 * - With `chain.finalityConfirmations` above 1 the log answers for a block below
 *   the head, whose settings are older than the head read. That isn't used.
 * - Rows read before this node's own last change of a graph's settings don't
 *   answer. The change counts on this node from the moment it is made.
 *
 * Transfers of a graph carry its id in another topic and are not among the
 * rows. They change the owner, never who may read, so the owner is not returned.
 */
export async function readContextGraphReadAuthorityFromEventLogV1(
  input: EventLogReadAuthorityInputV1,
  contextGraphId: bigint,
  options: ContextGraphAuthorityReadOptions = {},
): Promise<ContextGraphEventLogReadAuthority | undefined> {
  options.signal?.throwIfAborted();
  const known = input.knownCoverage();
  const source = input.currentSource();
  const boundAddress = input.requireContextGraphStorage().target;
  const contractAddress = typeof boundAddress === 'string' && ethers.isAddress(boundAddress)
    ? boundAddress.toLowerCase() : undefined;
  if (known === undefined || source === undefined || contractAddress === undefined
    || known.contractAddress !== contractAddress || source.contractAddress !== contractAddress
    || resolveContextGraphAuthorityIndexStaleMs(input.index.projectionTickMs)
      > resolveContextGraphAuthorityIndexStaleMs(resolveContextGraphAuthorityIndexTickMs(undefined))) return undefined;
  const target = contextGraphAuthorityIndexIdFromBigInt(contextGraphId);
  try {
    const { anchor } = await source.resolveAnchor({
      deploymentBlockNumber: known.coverageFrom,
      finalityConfirmations: input.finalityConfirmations(),
    });
    if (anchor === undefined || anchor.finalized.number !== anchor.head.number
      || anchor.fetchedAtMs <= input.index.projectionsClearedAtMs) return undefined;
    let answer = input.answers.at(source, known.coverageFrom, anchor).get(target);
    if (answer === undefined) {
      const events = await source.pageSource.readContextGraphEvents(
        contextGraphId, known.coverageFrom, anchor.finalized.number, options.signal ?? new AbortController().signal,
      );
      const { checkpoint } = reduceContextGraphAuthorityIndexPage({
        deploymentBlockNumber: known.coverageFrom,
        throughBlockNumber: anchor.finalized.number,
        throughBlockHash: anchor.finalized.hash,
        events,
      });
      const state = checkpoint.states.find(({ contextGraphId: id }) => id === target);
      if (state === undefined) return undefined;
      answer = Object.freeze({
        contextGraphId: target,
        nameHash: state.nameHash,
        active: state.active,
        accessPolicy: state.accessPolicy,
        participantAgents: state.participantAgents,
      });
    }
    if (!await source.anchorHolds(anchor)) return undefined;
    options.signal?.throwIfAborted();
    // The owner of the log, the contract and this node's own changes may have moved during the awaits.
    if (input.currentSource() !== source || input.requireContextGraphStorage().target !== boundAddress
      || anchor.fetchedAtMs <= input.index.projectionsClearedAtMs) return undefined;
    input.answers.keep(source, known.coverageFrom, anchor, answer);
    return answer;
  } catch {
    options.signal?.throwIfAborted();
    // A range the log doesn't hold, or rows that make no sense together: the chain decides.
    return undefined;
  }
}
