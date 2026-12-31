import type {
  ChainIdV1,
  Digest32V1,
  EvmAddressV1,
  BlockNumberV1,
} from '@origintrail-official/dkg-core';

import {
  CURRENT_FINALIZED_EVM_READ_ATTEMPT_TIMEOUT_MS_V1,
  CURRENT_FINALIZED_EVM_READ_MAX_RPC_RESPONSE_BYTES_V1,
  CURRENT_FINALIZED_EVM_READ_MAX_RETURN_BYTES_V1,
  CurrentFinalizedEvmCallErrorV1,
} from './current-finalized-evm-read-profile.js';
import type { StrictCurrentFinalizedEvmReadCallV1 } from './current-finalized-evm-read-model.js';
import { createSharedFinalizedReadAdmissionV1 } from './finalized-chain-read-admission.js';
import {
  CURRENT_FINALIZED_EVM_SNAPSHOT_TOTAL_DEADLINE_MS_V1,
  type StrictCurrentFinalizedEvmSnapshotRequestV1,
} from './current-finalized-evm-snapshot.js';
import {
  executeStrictFinalizedEvmBatchV1,
  type StrictFinalizedEvmBatchExecutorResultV1,
} from './strict-current-finalized-evm-batch-executor.js';
import {
  cancelled,
  isRateLimited,
  timedOut,
  unavailable,
} from './strict-current-finalized-evm-errors.js';
import {
  createDeadlineScopeV1,
  createStrictFinalizedAnchorProfilePolicyV1,
  createStrictFinalizedEndpointRunnerV1,
  settleStrictFinalizedParallelBatchV1,
  type StrictFinalizedAnchorProfilePolicyV1,
  type StrictFinalizedEndpointRunnerMessagesV1,
  unwrapStrictFinalizedParallelBatchFailureV1,
} from './strict-current-finalized-evm-lifecycle.js';
import {
  parseStrictFinalizedAnchorV1,
  parseStrictFinalizedChainIdV1,
  postStrictFinalizedJsonRpcV1,
  readStrictFinalityAnchorV1,
} from './strict-current-finalized-evm-rpc-client.js';
import {
  assertStrictFinalizedEvmCodeResultV1,
  createStrictFinalizedEvmCallParamsV1,
  createStrictFinalizedEvmCodeParamsV1,
  parseStrictFinalizedEvmCallResultV1,
} from './strict-current-finalized-evm-read-operations.js';
import type {
  DeadlineScopeV1,
  StrictFinalizedSnapshotConfigSnapshotV1,
} from './strict-current-finalized-evm-types.js';

interface SnapshotEndpointPreflightV1 {
  readonly anchorPolicy: StrictFinalizedAnchorProfilePolicyV1;
  readonly lastRequestId: number;
}

type SnapshotRpcV1 = (
  method: string,
  params: readonly unknown[],
) => Promise<unknown>;

export interface StrictFinalizedSnapshotTransportSessionV1 {
  readonly chainId: ChainIdV1;
  readonly blockNumber: BlockNumberV1;
  readonly blockHash: Digest32V1;
  readonly read: (
    calls: readonly StrictCurrentFinalizedEvmReadCallV1[],
  ) => Promise<readonly string[]>;
}

export interface StrictFinalizedSnapshotTransportV1 {
  <T>(
    request: StrictCurrentFinalizedEvmSnapshotRequestV1,
    consume: (session: StrictFinalizedSnapshotTransportSessionV1) => Promise<T>,
  ): Promise<T>;
}

/**
 * A scan makes several requests per row, and public endpoints allow only so
 * many a second. A request refused for that reason is sent again, unchanged, to
 * the same endpoint after these pauses. Any other failure ends the snapshot.
 */
const SNAPSHOT_RATE_LIMIT_PAUSES_MS_V1 = Object.freeze([250, 500, 1_000, 2_000]);
/**
 * How long a snapshot may take in all once a request was refused for that
 * reason. The caller holds up the shares of a graph, and other graphs give up
 * their turn after 30 seconds, so it ends before that.
 */
const SNAPSHOT_RATE_LIMITED_DEADLINE_MS_V1 = 25_000;

const SNAPSHOT_PREFLIGHT_PROBE_ADDRESS_V1 =
  '0x0000000000000000000000000000000000000000' as EvmAddressV1;

/**
 * Own the complete endpoint/preflight/deadline/anchor lifecycle for one scoped
 * finalized snapshot. Consumers receive only a pinned read session; transport
 * internals never leak into the snapshot materialization layer.
 */
export function createStrictFinalizedSnapshotTransportV1(
  config: StrictFinalizedSnapshotConfigSnapshotV1,
): StrictFinalizedSnapshotTransportV1 {
  const runEndpoint = createStrictFinalizedEndpointRunnerV1({
    chainId: config.chainId,
    endpoints: config.endpoints,
    // Process-wide: the invariant is one pinned scan per CHAIN, across RFC64,
    // W2 and any future owner — not one per transport instance.
    admission: createSharedFinalizedReadAdmissionV1(config.owner),
    totalDeadlineMs: CURRENT_FINALIZED_EVM_SNAPSHOT_TOTAL_DEADLINE_MS_V1,
    attemptTimeoutMs: CURRENT_FINALIZED_EVM_READ_ATTEMPT_TIMEOUT_MS_V1,
    messages: createSnapshotEndpointRunnerMessagesV1(config.chainId),
  });
  const run: StrictFinalizedSnapshotTransportV1 = async <T>(
    request: StrictCurrentFinalizedEvmSnapshotRequestV1,
    consume: (session: StrictFinalizedSnapshotTransportSessionV1) => Promise<T>,
  ): Promise<T> => {
    const rateLimitedEndsAt = performance.now() + SNAPSHOT_RATE_LIMITED_DEADLINE_MS_V1;
    return runEndpoint({
      chainId: request.chainId,
      signal: request.signal,
      attempt: (endpoint, _attempt, deadline) =>
        preflightSnapshotEndpoint(config, endpoint, deadline.signal),
      accept: (endpoint, preflight, totalDeadline) => executePinnedSnapshotScope(
        config,
        endpoint,
        preflight,
        request,
        consume,
        totalDeadline,
        rateLimitedEndsAt,
      ),
    });
  };
  return Object.freeze(run);
}

function createSnapshotEndpointRunnerMessagesV1(
  chainId: ChainIdV1,
): StrictFinalizedEndpointRunnerMessagesV1 {
  return Object.freeze({
    chainMismatch: (requested: ChainIdV1) =>
      `Snapshot adapter is configured for chain ${chainId}, not ${requested}`,
    cancelledBeforeAdmission:
      'Current-finalized snapshot was cancelled before transport admission',
    cancelled: 'Current-finalized snapshot was cancelled',
    totalDeadlineLabel: 'current-finalized snapshot total deadline',
    totalDeadline: (timeoutMs: number) =>
      `Current-finalized snapshot deadline exceeded ${timeoutMs}ms`,
    attemptDeadlineLabel: (attempt: number) =>
      `current-finalized snapshot preflight ${attempt}`,
    attemptDeadline: (timeoutMs: number) =>
      `Current-finalized snapshot preflight exceeded ${timeoutMs}ms`,
    attemptFailure: 'Current-finalized snapshot preflight failed closed',
    noEndpoint: 'No configured endpoint completed finalized snapshot preflight',
    saturated: (active: number, holder?: string) =>
      `Chain ${chainId} already has ${active} finalized snapshot in flight`
      + (holder === undefined ? '' : ` (held by ${holder})`),
  });
}

async function preflightSnapshotEndpoint(
  config: StrictFinalizedSnapshotConfigSnapshotV1,
  endpoint: string,
  signal: AbortSignal,
): Promise<SnapshotEndpointPreflightV1> {
  let requestId = 0;
  const rpc = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    requestId += 1;
    return postStrictFinalizedJsonRpcV1(
      endpoint,
      requestId,
      method,
      params,
      CURRENT_FINALIZED_EVM_READ_MAX_RPC_RESPONSE_BYTES_V1,
      signal,
    );
  };
  const remoteChainId = parseStrictFinalizedChainIdV1(
    await rpc('eth_chainId', Object.freeze([])),
  );
  if (remoteChainId !== config.chainId) {
    throw new CurrentFinalizedEvmCallErrorV1(
      'chain-mismatch',
      `Configured snapshot endpoint reported chain ${remoteChainId}, expected ${config.chainId}`,
    );
  }
  const anchor = await readStrictFinalityAnchorV1(
    rpc,
    config.finalityConfirmations,
    'current finalized snapshot header',
  );
  const anchorPolicy = createStrictFinalizedAnchorProfilePolicyV1(
    config.blockReferenceProfile,
    anchor,
  );
  await probeSnapshotReadProfile(rpc, anchorPolicy.blockReferenceForProbe);
  await anchorPolicy.assertScopeStillPinned(
    async () => parseStrictFinalizedAnchorV1(
      await rpc(
        'eth_getBlockByNumber',
        Object.freeze([anchor.blockNumberQuantity, false]),
      ),
      'post-preflight numbered header',
    ),
    'Snapshot read-profile preflight did not preserve the resolved finalized anchor',
  );
  return Object.freeze({ anchorPolicy, lastRequestId: requestId });
}

async function probeSnapshotReadProfile(
  rpc: SnapshotRpcV1,
  blockReference: unknown,
): Promise<void> {
  try {
    assertStrictFinalizedEvmCodeResultV1(
      await rpc(
        'eth_getCode',
        createStrictFinalizedEvmCodeParamsV1(
          SNAPSHOT_PREFLIGHT_PROBE_ADDRESS_V1,
          blockReference,
        ),
      ),
      { allowNoCode: true },
    );
    const probeCall = Object.freeze({
      to: SNAPSHOT_PREFLIGHT_PROBE_ADDRESS_V1,
      data: '0x',
    });
    parseStrictFinalizedEvmCallResultV1(
      await rpc(
        'eth_call',
        createStrictFinalizedEvmCallParamsV1(probeCall, blockReference),
      ),
      CURRENT_FINALIZED_EVM_READ_MAX_RETURN_BYTES_V1,
    );
  } catch (cause) {
    throw unavailable(
      'Configured snapshot endpoint cannot execute the required finalized read profile',
      cause,
    );
  }
}

async function executePinnedSnapshotScope<T>(
  config: StrictFinalizedSnapshotConfigSnapshotV1,
  endpoint: string,
  preflight: SnapshotEndpointPreflightV1,
  request: StrictCurrentFinalizedEvmSnapshotRequestV1,
  consume: (session: StrictFinalizedSnapshotTransportSessionV1) => Promise<T>,
  totalDeadline: DeadlineScopeV1,
  rateLimitedEndsAt: number,
): Promise<T> {
  const rpc = createPinnedSnapshotRpcClient(
    endpoint,
    preflight.lastRequestId,
    request,
    totalDeadline,
    rateLimitedEndsAt,
  );
  const deployedTargets = new Set<EvmAddressV1>();
  const { anchorPolicy } = preflight;
  const session = Object.freeze({
    chainId: config.chainId,
    blockNumber: anchorPolicy.anchor.blockNumber,
    blockHash: anchorPolicy.anchor.blockHash,
    read: (
      calls: readonly StrictCurrentFinalizedEvmReadCallV1[],
    ) => executeSnapshotBatch(
      anchorPolicy,
      calls,
      deployedTargets,
      rpc,
      totalDeadline,
    ),
  } satisfies StrictFinalizedSnapshotTransportSessionV1);
  const result = await consume(session);
  await anchorPolicy.assertScopeStillPinned(
    async () => parseStrictFinalizedAnchorV1(
      await rpc(
        'eth_getBlockByNumber',
        Object.freeze([anchorPolicy.anchor.blockNumberQuantity, false]),
      ),
      'post-snapshot numbered header',
    ),
    'Pinned snapshot hash sandwich did not preserve the resolved finalized anchor',
  );
  if (request.signal.aborted) {
    throw cancelled('Current-finalized snapshot was cancelled');
  }
  if (totalDeadline.timedOut()) {
    throw timedOut(
      `Current-finalized snapshot deadline exceeded ${CURRENT_FINALIZED_EVM_SNAPSHOT_TOTAL_DEADLINE_MS_V1}ms`,
    );
  }
  return result;
}

function createPinnedSnapshotRpcClient(
  endpoint: string,
  lastRequestId: number,
  request: StrictCurrentFinalizedEvmSnapshotRequestV1,
  totalDeadline: DeadlineScopeV1,
  rateLimitedEndsAt: number,
): SnapshotRpcV1 {
  let requestId = lastRequestId;
  let rateLimited = false;
  const timeLeftMs = (): number => rateLimited
    ? Math.max(0, rateLimitedEndsAt - performance.now())
    : Number.POSITIVE_INFINITY;
  const assertTimeLeft = (): void => {
    if (request.signal.aborted || timeLeftMs() > 0) return;
    throw timedOut(
      `Current-finalized snapshot on a rate-limited endpoint exceeded ${SNAPSHOT_RATE_LIMITED_DEADLINE_MS_V1}ms`,
    );
  };
  const send = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    if (request.signal.aborted) {
      throw cancelled('Current-finalized snapshot was cancelled');
    }
    if (totalDeadline.timedOut()) {
      throw timedOut(
        `Current-finalized snapshot deadline exceeded ${CURRENT_FINALIZED_EVM_SNAPSHOT_TOTAL_DEADLINE_MS_V1}ms`,
      );
    }
    assertTimeLeft();
    const rpcDeadline = createDeadlineScopeV1(
      totalDeadline.signal,
      Math.min(CURRENT_FINALIZED_EVM_READ_ATTEMPT_TIMEOUT_MS_V1, timeLeftMs()),
      `current-finalized snapshot JSON-RPC ${method}`,
    );
    requestId += 1;
    try {
      const result = await postStrictFinalizedJsonRpcV1(
        endpoint,
        requestId,
        method,
        params,
        CURRENT_FINALIZED_EVM_READ_MAX_RPC_RESPONSE_BYTES_V1,
        rpcDeadline.signal,
      );
      assertPinnedSnapshotRpcLifecycleV1(request, totalDeadline, rpcDeadline);
      return result;
    } catch (cause) {
      assertTimeLeft();
      assertPinnedSnapshotRpcLifecycleV1(request, totalDeadline, rpcDeadline);
      if (cause instanceof CurrentFinalizedEvmCallErrorV1) throw cause;
      throw unavailable('Current-finalized snapshot JSON-RPC failed closed', cause);
    } finally {
      rpcDeadline.close();
    }
  };
  return async (method: string, params: readonly unknown[]): Promise<unknown> => {
    for (const pauseMs of SNAPSHOT_RATE_LIMIT_PAUSES_MS_V1) {
      try {
        return await send(method, params);
      } catch (cause) {
        if (!isRateLimited(cause)) throw cause;
        rateLimited = true;
      }
      // Cut short by a cancelled request or a deadline, which `send` then reports.
      await pauseV1(Math.min(pauseMs, timeLeftMs()), totalDeadline.signal);
    }
    return send(method, params);
  };
}

function pauseV1(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

function assertPinnedSnapshotRpcLifecycleV1(
  request: StrictCurrentFinalizedEvmSnapshotRequestV1,
  totalDeadline: DeadlineScopeV1,
  rpcDeadline: DeadlineScopeV1,
): void {
  if (request.signal.aborted) {
    throw cancelled('Current-finalized snapshot was cancelled');
  }
  if (totalDeadline.timedOut()) {
    throw timedOut(
      `Current-finalized snapshot deadline exceeded ${CURRENT_FINALIZED_EVM_SNAPSHOT_TOTAL_DEADLINE_MS_V1}ms`,
    );
  }
  if (rpcDeadline.timedOut()) {
    throw timedOut(
      `Current-finalized snapshot JSON-RPC exceeded ${CURRENT_FINALIZED_EVM_READ_ATTEMPT_TIMEOUT_MS_V1}ms`,
    );
  }
}

async function executeSnapshotBatch(
  anchorPolicy: StrictFinalizedAnchorProfilePolicyV1,
  calls: readonly StrictCurrentFinalizedEvmReadCallV1[],
  deployedTargets: Set<EvmAddressV1>,
  rpc: SnapshotRpcV1,
  totalDeadline: DeadlineScopeV1,
): Promise<readonly string[]> {
  const executeCallsAt = (blockReference: unknown) => executeStrictFinalizedEvmBatchV1({
    calls,
    blockReference,
    deployedTargets,
    rpc,
    settle: (operations) => settleStrictFinalizedParallelBatchV1(operations, totalDeadline),
  });

  let batch: Readonly<StrictFinalizedEvmBatchExecutorResultV1>;
  try {
    batch = await anchorPolicy.executeBatchAtAnchor({
      executeAtReference: executeCallsAt,
      readPostAnchor: async () => parseStrictFinalizedAnchorV1(
        await rpc(
          'eth_getBlockByNumber',
          Object.freeze([anchorPolicy.anchor.blockNumberQuantity, false]),
        ),
        'post-snapshot numbered header',
      ),
      anchorMismatchMessage:
        'Pinned snapshot hash sandwich did not preserve the resolved finalized anchor',
    });
  } catch (cause) {
    throw unwrapStrictFinalizedParallelBatchFailureV1(cause);
  }
  for (const target of batch.verifiedTargets) deployedTargets.add(target);
  return batch.returnData;
}
