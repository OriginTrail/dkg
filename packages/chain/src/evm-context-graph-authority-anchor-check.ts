// SPDX-License-Identifier: Apache-2.0
import type { Block, JsonRpcProvider } from 'ethers';
import type { ContextGraphAuthorityReadOptions } from './chain-adapter.js';
import type { ChainEventLogAuthoritySource } from './chain-event-log-binding.js';
import type { ContextGraphAuthorityIndexProjection } from './context-graph-authority-index-projection.js';
import { contextGraphAuthorityProjectionAnchorProvenByLogV1 } from './evm-context-graph-authority-retained.js';
import { withRpcUsageConsumer } from './rpc-usage.js';
import type { ReadOpts } from './rpc-failover-client.js';
import { activeRpcRequestContext } from './rpc-request-transport.js';
import { waitForSignal } from './wait-for-signal.js';

/** How long "the anchor block is still the same" answers further bounded reads, from the moment the chain was asked. */
export const SHARED_AUTHORITY_ANCHOR_CHECK_MS = 1_000;

interface SharedAnchorCheck {
  /** When the check that said "still the same" asked the chain. */
  provenAtMs?: number;
  /** The check under way, and when it began. It never rejects: true is "still the same", false is no such answer. */
  running?: Readonly<{ startedAtMs: number; lane: string; settled: Promise<boolean> }>;
}

interface AnchorCheckDependencies {
  readonly currentSource: () => ChainEventLogAuthoritySource | undefined;
  readonly contractAddress: () => Promise<string>;
  readonly readTipProvider: <T>(
    label: string, read: (provider: JsonRpcProvider) => Promise<T>, options?: ReadOpts,
  ) => Promise<T>;
  readonly readBlock: (
    provider: JsonRpcProvider, block: number, operation: string, signal?: AbortSignal,
  ) => Promise<Block | null>;
}

/**
 * Is the block a kept projection is anchored at still on the chain?
 *
 * The node's own log answers first, without a request. Where it can't, the
 * block is read from an endpoint. Bounded reads share that request: those of the
 * same request class and priority that run at the same time wait for one answer, and "still the same" counts for
 * {@link SHARED_AUTHORITY_ANCHOR_CHECK_MS}. This is less than a bounded read
 * accepts from the log, which speaks for its projection until the next pass of
 * the index without any look at the chain. Every other answer (another hash, no
 * block, an error, a caller that left) belongs to the read that got it, and the
 * next read asks for itself. A read that isn't bounded always asks for itself.
 *
 * The check is about the block only. How long a projection answers, and so when
 * a removed member or a changed setting is noticed, is decided by the
 * projection cache from the age of its data; a shared check doesn't move that.
 * An answer belongs to one projection object, so the next projection starts
 * without one.
 */
export function createAuthorityAnchorCheckV1(dependencies: AnchorCheckDependencies) {
  const checks = new WeakMap<ContextGraphAuthorityIndexProjection, SharedAnchorCheck>();

  const readAnchor = (
    cached: ContextGraphAuthorityIndexProjection, operationLabel: string, signal: AbortSignal | undefined,
  ): Promise<boolean | undefined> => dependencies.readTipProvider(
    `${operationLabel} cached projection anchor`,
    async (provider) => {
      const anchor = await withRpcUsageConsumer(
        'authorityProjection.validateAnchor',
        () => dependencies.readBlock(
          provider, cached.finalized.number, `${operationLabel} cached projection anchor block`, signal,
        ),
      );
      if (anchor?.hash == null) return undefined;
      return anchor.hash.toLowerCase() === cached.finalized.hash.toLowerCase();
    },
    { signal },
  );

  const readSharedAnchor = async (
    cached: ContextGraphAuthorityIndexProjection, operationLabel: string, signal: AbortSignal | undefined,
  ): Promise<boolean | undefined> => {
    let check = checks.get(cached);
    if (check === undefined) checks.set(cached, check = {});
    const isRecent = (sinceMs: number): boolean => performance.now() - sinceMs < SHARED_AUTHORITY_ANCHOR_CHECK_MS;
    if (check.provenAtMs !== undefined && isRecent(check.provenAtMs)) return true;
    const { requestClass, admissionPriority } = activeRpcRequestContext();
    const lane = `${requestClass}|${admissionPriority ?? ''}`;
    const { running } = check;
    if (running !== undefined && running.lane === lane && isRecent(running.startedAtMs)
      && await waitForSignal(running.settled, signal)) return true;
    signal?.throwIfAborted();

    const startedAtMs = performance.now();
    const answer = readAnchor(cached, operationLabel, signal);
    const mine = { startedAtMs, lane, settled: answer.then((isCurrent) => isCurrent === true, () => false) };
    check.running = mine;
    try {
      const isCurrent = await answer;
      if (isCurrent === true) check.provenAtMs = Math.max(check.provenAtMs ?? startedAtMs, startedAtMs);
      else delete check.provenAtMs;
      return isCurrent;
    } finally {
      if (check.running === mine) delete check.running;
    }
  };

  return async (
    cached: ContextGraphAuthorityIndexProjection,
    operationLabel: string,
    options: Pick<ContextGraphAuthorityReadOptions, 'signal' | 'freshness'>,
  ): Promise<boolean | undefined> => {
    const provenByLog = await contextGraphAuthorityProjectionAnchorProvenByLogV1(
      cached, dependencies.currentSource(), await dependencies.contractAddress(),
    );
    // `anchorHolds` has no caller signal of its own. Re-check after that
    // await before either serving the cache or beginning provider fallback.
    options.signal?.throwIfAborted();
    if (provenByLog === true) return true;
    return options.freshness === 'bounded'
      ? readSharedAnchor(cached, operationLabel, options.signal)
      : readAnchor(cached, operationLabel, options.signal);
  };
}
