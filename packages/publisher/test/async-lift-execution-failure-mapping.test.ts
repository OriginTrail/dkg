/**
 * GH#2945 / #2943 item 1 - characterization of the decision `recordExecutionFailure` makes.
 *
 * `recordExecutionFailure` chooses the failed-from state, the failure code, the message and the
 * timeout metadata of every job that fails while a publish is being executed, on the double-publish safety
 * lane (#2940 / #2942): a typed pre-send failure is recorded from 'validated' and retried as the SAME job; a
 * failure that may have left a transaction on the wire stays a held broadcast failure. This table pins the
 * current answer for each shape, driven through the real publisher at each persisted status, so the decision
 * can be extracted into a pure function without anyone having to re-derive what the old nested branches did.
 *
 * GH#3419: unknown pre-validation throws no longer establish content failure or retry safety.
 * Invalid (code, origin) pairs still reject without discarding persisted evidence.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { RpcEndpointsExhaustedError, hostOnlyRpcText } from '@origintrail-official/dkg-chain';
import { StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import { PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE, formatPublishAuthorNotCustodialMessage } from '@origintrail-official/dkg-core';
import {
  RpcPreconditionError,
  SubGraphLookupUnavailableError,
  getLiftJobFailurePolicy,
  type ActiveLiftJobClaim,
  type ExecutionFailureEvidence,
  type LiftJobFailureCode,
  type LiftJobState,
  type TripleStoreAsyncLiftPublisher,
} from '../src/index.js';
import { isKnowledgeAssetPublishPreconditionFailure, mapExecutionFailure } from '../src/async-lift-execution-failure.js';
import { AuthorNotContextGraphPublisherError } from '../src/author-publisher-preflight.js';
import { CONTROL_STATUS } from '../src/async-lift-control-plane.js';
import { isHeldForChainProof } from '../src/async-lift-retry-disposition.js';
import {
  TX_HASH,
  corruptHeadError,
  confirmedPublishResult,
  createAsyncLift2270Harness,
  expectFailed,
} from './_helpers/async-lift-2270-harness.js';
import { KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { RETRY_LANE, adapterRewrap, createStoreRejectionFixtures, legacyAdapterRewrap, schedulerBusy } from './_helpers/store-rejection-2940.js';
import {
  KEYED_RPC_URL,
  boundedRequestTimeout,
  broadcastExhausted,
  exhaustedWithoutKeywords,
  governorQueueFull,
  keyedExhaustedWithoutKeywords,
  nameLookupWithoutMajority,
  preparationExhausted,
  receiptLookupFailed,
  receiptWaitTimeout,
} from './_helpers/rpc-prep-failure-2942.js';

type PersistedStatus = 'claimed' | 'validated' | 'broadcast';

interface MappingRow {
  readonly name: string;
  /** The job's PERSISTED status when the failure is recorded (read under the transition lock). */
  readonly persisted: PersistedStatus;
  /** The origin the caller reports. */
  readonly requested: LiftJobState;
  readonly error: () => unknown;
  readonly evidence?: ExecutionFailureEvidence;
  readonly expected:
    | {
        readonly origin: LiftJobState;
        readonly code: LiftJobFailureCode;
        /** Timeout metadata is present (the `timeoutMs: 0` placeholder, stamped by the clock). */
        readonly timeout?: true;
        /** Exact persisted message; defaults to the thrown message, host-reduced. */
        readonly message?: string;
      }
    | { readonly rejects: RegExp };
}

const PROVEN = { neverDispatched: true } as const;
const MAYBE_SENT = { neverDispatched: false } as const;

const typedStoreNotStarted = () => new StoreOperationTimeoutError({
  backend: 'managed-oxigraph',
  operation: 'construct',
  outcome: 'not_started',
  message: 'Managed Oxigraph is recovering; construct was not started',
});
const indeterminateStoreTimeout = () => new StoreOperationTimeoutError({
  backend: 'managed-oxigraph', operation: 'query', outcome: 'indeterminate',
});
const plainTypedNotStarted = () => ({ code: 'STORE_OPERATION_TIMEOUT', outcome: 'not_started' });
const precondition = (cause: unknown) => new RpcPreconditionError({
  method: 'getEvmChainId', message: 'chain id read failed', url: KEYED_RPC_URL, cause,
});
const withCode = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);
const authorityUnavailable = (reason?: string) => withCode('registered-CG authority gate refused', {
  code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', ...(reason === undefined ? {} : { reason }),
});
// OT-RFC-76: the publisher's own refusal of an author missing from the graph's publisher list.
const unlistedAuthor = () => new AuthorNotContextGraphPublisherError(42n, '0x1111111111111111111111111111111111111111');
// Proposed publisher-local contract; no production export is needed to author the regression.
const catalogProofUnavailable = (site = 'finalized-proof', cause: unknown = exhaustedWithoutKeywords()) =>
  withCode('Catalog floor verification could not complete', {
    code: 'CATALOG_FLOOR_AUTHORITY_UNAVAILABLE', site, cause,
  });
const txHashBearingKeywordless = () => new RpcEndpointsExhaustedError(
  'publish transaction preparation failed on all configured RPC endpoints: 429 Too Many Requests',
  { rpcUrls: [], txHash: TX_HASH },
);
const nullPrototypeThrow = () => Object.create(null);

const to = (origin: LiftJobState, code: LiftJobFailureCode, extra: { timeout?: true; message?: string } = {}) =>
  ({ origin, code, ...extra, ...(code === 'validation_unknown' ? { message: 'Publication validation failed for an unknown reason' } : {}) }) as const;
const preSend = to('validated', 'workspace_unavailable');
const row = (
  name: string,
  persisted: PersistedStatus,
  requested: LiftJobState,
  error: () => unknown,
  expected: MappingRow['expected'],
  evidence?: ExecutionFailureEvidence,
): MappingRow => ({ name, persisted, requested, error, expected, evidence });

const MAPPING_ROWS: readonly MappingRow[] = [
  // --- A. a failure while the job is still 'claimed' (the preflight / validation call sites) ---------
  row('A typed transient failure with no keyword is recorded retryable (the C conjunct)', 'claimed', 'claimed',
    keyedExhaustedWithoutKeywords, to('claimed', 'workspace_unavailable')),
  row('a transient failure naming a transaction is NOT typed-transient: keyword-less -> terminal', 'claimed', 'claimed',
    txHashBearingKeywordless, to('claimed', 'validation_unknown')),
  row('a transient failure naming a transaction still matches the keyword chain', 'claimed', 'claimed',
    () => broadcastExhausted(TX_HASH), to('claimed', 'validation_unknown')),
  row('the ACK-precondition wrapper is unwrapped exactly one level', 'claimed', 'claimed',
    () => precondition(exhaustedWithoutKeywords()), to('claimed', 'workspace_unavailable')),
  row('two wrappers are not unwrapped', 'claimed', 'claimed',
    () => precondition(precondition(exhaustedWithoutKeywords())), to('claimed', 'validation_unknown')),
  row('only the ACK-precondition wrapper is unwrapped, not an arbitrary cause', 'claimed', 'claimed',
    () => new Error('wrapped', { cause: exhaustedWithoutKeywords() }), to('claimed', 'validation_unknown')),
  row('a claimed origin on a validated record is not the C lane (persisted status decides)', 'validated', 'claimed',
    exhaustedWithoutKeywords, to('claimed', 'validation_unknown')),
  row('at claimed a typed store rejection is classified by its words (no proof exists yet)', 'claimed', 'claimed',
    () => schedulerBusy(), to('claimed', 'workspace_unavailable')),
  row('at claimed a typed not_started with no keyword is classified by its words only', 'claimed', 'claimed',
    typedStoreNotStarted, to('claimed', 'workspace_unavailable')),

  // --- B. misleading prose cannot establish a cause or retry permission (GH#3419) ------
  ...([
    ['timeout', 'request timeout while reading', 'workspace_unavailable'],
    ['timed out', 'the read timed out', 'workspace_unavailable'],
    ['unavailable', 'resolver unavailable', 'workspace_unavailable'],
    ['query', 'bad query', 'workspace_unavailable'],
    ['store', 'store is busy', 'workspace_unavailable'],
    ['authority', 'authority denied', 'authority_forbidden'],
    ['workspace', 'workspace missing', 'workspace_slice_not_found'],
    ['root', 'root differs', 'workspace_slice_not_found'],
    ['none', 'something else entirely', 'validation_unknown'],
    ['timeout before authority', 'authority check timeout', 'workspace_unavailable'],
    ['authority before workspace', 'workspace authority', 'authority_forbidden'],
    ['store before root', 'store root', 'workspace_unavailable'],
  ] as const).map(([label, message]) =>
    row(`untyped prose: ${label}`, 'claimed', 'claimed', () => new Error(message), to('claimed', 'validation_unknown'))),

  // --- C. structured preconditions decide the code, at either pre-send origin ------------------------
  row('structured: stale publish intent', 'validated', 'validated',
    () => withCode('intent is stale', { code: 'PUBLISH_INTENT_STALE' }), to('validated', 'publish_intent_stale')),
  // GH#3049 — an update refused at SWM staging by the legacy SWM retirement fence: raised before anything is
  // signed, and the fence ends on its own, so it is the retryable pre-send code (the agent pins the literal).
  row('structured: legacy SWM retirement fence at update staging', 'validated', 'validated',
    () => withCode('RFC-64 legacy SWM boundary retirement is in progress; retry promotion',
      { code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS' }),
    to('validated', 'workspace_unavailable')),
  row('structured: the owner has not answered yet for a sub-graph', 'validated', 'validated',
    () => new SubGraphLookupUnavailableError('graph', 'reports', 'the node of the graph\'s owner could not be reached'),
    to('validated', 'workspace_unavailable')),
  row('structured: fee cap below base fee', 'validated', 'validated',
    () => withCode('fee cap too low', { code: 'FEE_CAP_BELOW_BASE_FEE' }), to('validated', 'fee_cap_below_base_fee')),
  row('structured: a fee-cap failure from claimed is an invalid (code, origin) pair - rejects, nothing recorded', 'claimed', 'claimed',
    () => withCode('fee cap too low', { code: 'FEE_CAP_BELOW_BASE_FEE' }), { rejects: /Invalid LiftJob failure state/ }),
  ...(['claimed', 'validated'] as const).map(state => row(`structured: another publish of the asset is open, from ${state}`, state, state,
    () => withCode('tx 0x12 timed out', { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' }), to(state, 'workspace_unavailable', {
      message: 'Another publish of this asset is running, or its transaction is not settled yet. Nothing was sent for this job. '
        + 'The node tries it again by itself until its tries are spent.',
    }))),
  row('structured: the result of the registration is open', 'validated', 'validated',
    () => Object.assign(withCode('tx 0x12 timed out waiting for a receipt', { code: 'RPC_TIMEOUT', txHash: '0x12' }), { registrationOutcomeOpen: true }),
    to('validated', 'workspace_unavailable', {
      message: 'The context graph is being registered on chain, and the result is not known yet. Nothing was published for this job. '
        + 'The node tries it again by itself until its tries are spent. Registering the graph by hand shows what is missing.',
    })),
  row('structured: the registration is refused for the name while an earlier one is open', 'validated', 'validated',
    () => Object.assign(withCode('taken.', { code: 'CONTEXT_GRAPH_NAME_TAKEN' }), { registrationOutcomeOpen: true }),
    to('validated', 'authority_forbidden', { message: 'taken. This job has ended. When the reason is gone, queue the publish again.' })),
  row('structured: the share expired while the job waited', 'claimed', 'claimed',
    () => withCode('The share of "secret" has expired', { code: 'PUBLISH_SHARE_EXPIRED' }), to('claimed', 'publish_intent_stale', {
      message: 'The share of this asset has expired while the job waited, so nothing was published. '
        + 'Share the asset again, then queue the publish again.',
    })),
  row('structured: corrupt workspace head', 'claimed', 'claimed', corruptHeadError, to('claimed', 'workspace_unavailable')),
  row('structured: not a full share', 'validated', 'validated',
    () => withCode('not a complete full share', { code: 'PUBLISH_NOT_FULL_SHARE' }), to('validated', 'canonicalization_failed')),
  row('structured: context graph not registered', 'validated', 'validated',
    () => withCode('is not registered on-chain', { code: 'CG_NOT_REGISTERED' }), to('validated', 'canonicalization_failed')),
  row('structured: the name of the context graph is taken on chain', 'validated', 'validated',
    () => withCode('its name is on chain as 7', { code: 'CONTEXT_GRAPH_NAME_TAKEN' }), to('validated', 'authority_forbidden', {
      message: 'its name is on chain as 7 This job has ended. When the reason is gone, queue the publish again.',
    })),
  row('structured: the name of the context graph has several numbers on chain', 'validated', 'validated',
    () => withCode('ambiguous name', { code: 'CONTEXT_GRAPH_NAME_HASH_AMBIGUOUS' }), to('validated', 'authority_forbidden', {
      message: 'ambiguous name This job has ended. When the reason is gone, queue the publish again.',
    })),
  row('structured: author is not custodial', 'validated', 'validated',
    () => withCode('no custodial key', { code: PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE }), to('validated', 'authority_forbidden')),
  // A job's first refusal: an endpoint behind the chain refuses an author it has not seen listed yet.
  row('structured: author is not on the graph publisher list (OT-RFC-76), first refusal on the job', 'validated', 'validated',
    unlistedAuthor, to('validated', 'authority_unavailable')),
  row('structured: authority gate, transient reason', 'validated', 'validated',
    () => authorityUnavailable('authority-circuit-open'), to('validated', 'authority_unavailable')),
  row('structured: authority gate, terminal reason', 'validated', 'validated',
    () => authorityUnavailable('chain-access-policy-unknown'), to('validated', 'authority_forbidden')),
  row('structured: authority gate, unknown reason fails closed', 'validated', 'validated',
    () => authorityUnavailable('a-reason-nobody-registered'), to('validated', 'authority_forbidden')),
  row('structured: authority gate, no reason fails closed', 'validated', 'validated',
    () => authorityUnavailable(), to('validated', 'authority_forbidden')),
  row('a structured classification beats the pre-dispatch lane: the typed rejection is recorded from validated, with the structured code', 'validated', 'broadcast',
    () => Object.assign(schedulerBusy(), { message: formatPublishAuthorNotCustodialMessage('0xabc') }), to('validated', 'authority_forbidden'), PROVEN),

  // --- D. the pre-dispatch lane (P): proof + persisted 'validated' + a typed cause -------------------
  ...([
    ['scheduler busy', () => schedulerBusy()],
    ['a typed not_started with no keyword', typedStoreNotStarted],
    ['a plain-object typed not_started', plainTypedNotStarted],
    ["the adapter's write-ahead wrapper around a typed rejection", () => adapterRewrap(schedulerBusy())],
    ['a typed transient preparation exhaustion', preparationExhausted],
    ['a typed transient exhaustion with no keyword', keyedExhaustedWithoutKeywords],
    ['a full governor queue', governorQueueFull],
    ['a name lookup without a majority', nameLookupWithoutMajority],
    ['a bounded request timeout', boundedRequestTimeout],
    ['the ACK-precondition wrapper around a typed transient failure', () => precondition(exhaustedWithoutKeywords())],
  ] as const).map(([label, make]) =>
    row(`P lane: ${label}`, 'validated', 'broadcast', make, preSend, PROVEN)),
  // A typed rejection whose words match no keyword: only the P lane can make this retryable, so the row
  // discriminates it (with the same origin reported as validated, scheduler-busy's "timeout" would not).
  row('P lane with the same origin reported as validated', 'validated', 'validated', typedStoreNotStarted, preSend, PROVEN),

  // --- E. each conjunct of P is independent --------------------------------------------------------------
  row('no proof supplied -> legacy broadcast classification', 'validated', 'broadcast',
    () => schedulerBusy(), to('broadcast', 'tx_submit_timeout', { timeout: true })),
  row('proof says it may have been sent -> legacy', 'validated', 'broadcast',
    () => schedulerBusy(), to('broadcast', 'tx_submit_timeout', { timeout: true }), MAYBE_SENT),
  row('an empty evidence object is no proof', 'validated', 'broadcast',
    () => schedulerBusy(), to('broadcast', 'tx_submit_timeout', { timeout: true }), {} as ExecutionFailureEvidence),
  row('proof + typed cause but the record is already at broadcast -> legacy (the rollback failed)', 'broadcast', 'broadcast',
    () => schedulerBusy(), to('broadcast', 'tx_submit_timeout', { timeout: true }), PROVEN),
  row('proof + typed transient but the record is already at broadcast -> legacy', 'broadcast', 'broadcast',
    preparationExhausted, to('broadcast', 'tx_submit_timeout', { timeout: true }), PROVEN),
  row('proof + a transient failure that names a transaction -> legacy', 'validated', 'broadcast',
    () => broadcastExhausted(TX_HASH), to('broadcast', 'tx_submit_timeout', { timeout: true }), PROVEN),
  row('proof + a receipt-wait timeout (names a transaction) -> legacy', 'validated', 'broadcast',
    () => receiptWaitTimeout(TX_HASH), to('broadcast', 'tx_submit_timeout', { timeout: true }), PROVEN),
  row('proof + a receipt lookup failure -> legacy catch-all', 'validated', 'broadcast',
    receiptLookupFailed, to('broadcast', 'rpc_unavailable'), PROVEN),
  row('an untyped write-ahead failure is not a store rejection, even with the proof', 'validated', 'broadcast',
    () => adapterRewrap(new Error('ENOSPC: no space left on device')), to('broadcast', 'rpc_unavailable'), PROVEN),
  row('a wrapper that dropped its cause does not qualify', 'validated', 'broadcast',
    () => legacyAdapterRewrap(schedulerBusy()), to('broadcast', 'tx_submit_timeout', { timeout: true }), PROVEN),
  row('a typed cause on an arbitrary error is not unwrapped', 'validated', 'broadcast',
    () => new Error('some other failure', { cause: schedulerBusy() }), to('broadcast', 'rpc_unavailable'), PROVEN),
  row('an indeterminate store timeout never qualifies (its words name no timeout, so the catch-all)', 'validated', 'broadcast',
    indeterminateStoreTimeout, to('broadcast', 'rpc_unavailable'), PROVEN),
  row('two ACK-precondition wrappers do not qualify', 'validated', 'broadcast',
    () => precondition(precondition(exhaustedWithoutKeywords())), to('broadcast', 'rpc_unavailable'), PROVEN),
  row('a typed transient failure without the proof on a validated origin stays on the keyword chain', 'validated', 'validated',
    keyedExhaustedWithoutKeywords, to('validated', 'validation_unknown')),

  // --- F. the publish mapper (any origin that is not claimed/validated) --------------------------------
  row('a timeout-worded failure carries the placeholder timeout metadata', 'broadcast', 'broadcast',
    () => new Error('RPC submit timed out'), to('broadcast', 'tx_submit_timeout', { timeout: true })),
  row('a failure with no timeout wording carries none', 'broadcast', 'broadcast',
    () => new Error('transport exploded'), to('broadcast', 'rpc_unavailable')),
  row('insufficient funds', 'broadcast', 'broadcast', () => new Error('insufficient funds for gas'), to('broadcast', 'insufficient_funds')),
  row('nonce conflict', 'broadcast', 'broadcast', () => new Error('nonce too low'), to('broadcast', 'nonce_conflict')),
  row('revert', 'broadcast', 'broadcast', () => new Error('execution reverted'), to('broadcast', 'tx_reverted')),
  row('a permanent author refusal beats the timeout wording, and its metadata is dropped', 'broadcast', 'broadcast',
    () => withCode('timeout while selecting the author', { code: PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE }), to('broadcast', 'authority_forbidden')),
  row('an author missing from the graph publisher list is refused for good at broadcast too, not an RPC failure', 'broadcast', 'broadcast',
    unlistedAuthor, to('broadcast', 'authority_forbidden')),
  row('a legacy typed store rejection is not special at broadcast', 'broadcast', 'broadcast',
    () => schedulerBusy(), to('broadcast', 'tx_submit_timeout', { timeout: true })),

  // --- G. the message: the legacy path reads the thrown value verbatim, host-reduced -------------------
  row('a keyed RPC URL on the keyword chain is persisted as its host', 'validated', 'validated',
    () => new Error(`Store query failed while reading ${KEYED_RPC_URL}: busy`), to('validated', 'validation_unknown')),
  row('a keyed RPC URL on the publish mapper is persisted as its host', 'broadcast', 'broadcast',
    () => new Error(`execution reverted (info={ "requestUrl": "${KEYED_RPC_URL}" })`), to('broadcast', 'tx_reverted')),
  row('a keyed RPC URL on the typed pre-send lane is persisted as its host', 'validated', 'broadcast',
    keyedExhaustedWithoutKeywords, preSend, PROVEN),
  row('a string throw is its own message', 'claimed', 'claimed',
    () => 'timeout talking to the store', to('claimed', 'validation_unknown')),
  row('a plain object with a .message classifies as [object Object] on the legacy path', 'claimed', 'claimed',
    () => ({ message: 'timeout talking to the store' }), to('claimed', 'validation_unknown', { message: '[object Object]' })),
  row('a null throw', 'claimed', 'claimed', () => null, to('claimed', 'validation_unknown', { message: 'null' })),
  row('a null-prototype throw rejects on the legacy path, nothing recorded', 'claimed', 'claimed',
    nullPrototypeThrow, to('claimed', 'validation_unknown')),
  row('a hostile cause accessor does not escape the typed check', 'validated', 'broadcast',
    () => Object.defineProperty(
      Object.assign(new Error('hostile wrapper'), { code: 'CHAIN_WRITE_AHEAD_HOOK_FAILED' }),
      'cause',
      { get() { throw new Error('getter exploded'); } },
    ), to('broadcast', 'rpc_unavailable'), PROVEN),
  // The two branches read a non-Error throw differently: the legacy claimed/validated path reads
  // `String(error)`, the publish mapper prefers a string `.message`. Pinned, not endorsed.
  row('a non-Error throw with a .message: the publish mapper classifies on .message and persists it', 'broadcast', 'broadcast',
    () => ({ message: 'insufficient funds for gas' }), to('broadcast', 'insufficient_funds', { message: 'insufficient funds for gas' })),
  row('a serialized timeout uses the publish mapper facts for valid timeout metadata', 'broadcast', 'broadcast',
    () => ({ message: 'RPC submit timed out' }), to('broadcast', 'tx_submit_timeout', { timeout: true, message: 'RPC submit timed out' })),
];

describe('GH#2945 recordExecutionFailure: the failure decision, characterized through the real publisher', () => {
  const h = createAsyncLift2270Harness();
  const { stage } = createStoreRejectionFixtures(h);

  beforeEach(() => h.reset());

  async function sessionAt(persisted: PersistedStatus) {
    const publisher = h.createPublisher(RETRY_LANE);
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const claimed = await publisher.claimNext('wallet-1');
    if (!claimed) throw new Error('expected a claim');
    if (persisted !== 'claimed') await publisher.update(jobId, 'validated', { validation: KA_VM_VALIDATION });
    if (persisted === 'broadcast') {
      await publisher.update(jobId, 'broadcast', { broadcast: { txHash: TX_HASH, walletId: 'wallet-1', operationKind: 'create' } });
    }
    return { publisher, jobId, session: publisher.openClaimSession(claimed as ActiveLiftJobClaim) };
  }

  it.each(MAPPING_ROWS)('$name', async (r) => {
    const { publisher, jobId, session } = await sessionAt(r.persisted);

    if ('rejects' in r.expected) {
      await expect(session.recordExecutionFailure(r.requested, r.error(), r.evidence)).rejects.toThrow(r.expected.rejects);
      expect((await publisher.getStatus(jobId))?.status).toBe(r.persisted);
      return;
    }

    const error = r.error();
    const failed = expectFailed(await session.recordExecutionFailure(r.requested, error, r.evidence));
    const policy = getLiftJobFailurePolicy(r.expected.code);

    expect(failed.failure.failedFromState).toBe(r.expected.origin);
    expect(failed.failure.code).toBe(r.expected.code);
    expect(failed.failure.phase).toBe(policy.phase);
    expect(failed.failure.mode).toBe(policy.mode);
    expect(failed.failure.retryable).toBe(policy.retryable);
    expect(failed.failure.resolution).toBe(policy.resolution);
    expect(failed.failure.errorPayloadRef).toBe(`urn:dkg:publisher:error:${jobId}`);
    expect(failed.failure.message).toBe(
      r.expected.message ?? hostOnlyRpcText(error instanceof Error ? error.message : 'Unknown publication execution failure'),
    );
    if (r.expected.timeout) {
      expect(failed.failure.timeout).toEqual({
        timeoutMs: 0,
        timeoutAt: expect.any(Number),
        handling: 'check_chain_then_finalize_or_reset',
      });
      // Stamped by the publisher's own clock while the failure is recorded, so before the job's update stamp.
      expect(failed.failure.timeout?.timeoutAt).toBeGreaterThan(0);
      expect(failed.failure.timeout?.timeoutAt).toBeLessThanOrEqual(failed.timestamps.updatedAt);
    } else {
      expect(failed.failure.timeout).toBeUndefined();
    }
    // The schedule step runs on every failure: a retry is scheduled exactly for the codes that opt in.
    expect(failed.timestamps.nextRetryAt !== undefined).toBe(policy.autoRetry);
  });

  it('records nothing when the failure decision rejects: the job keeps its persisted status', async () => {
    const { publisher, jobId, session } = await sessionAt('validated');

    await expect(session.recordExecutionFailure('claimed', withCode('cap', { code: 'FEE_CAP_BELOW_BASE_FEE' }))).rejects.toThrow();

    expect((await publisher.getStatus(jobId))?.status).toBe('validated');
  });
});

describe('catalog proof availability at the real queued execution boundary', () => {
  function expectCatalogFailure(job: Awaited<ReturnType<TripleStoreAsyncLiftPublisher['processNext']>>) {
    if (job?.status !== 'failed') throw new Error(`expected failed, got ${job?.status ?? 'null'}`);
    return job;
  }
  async function expectHeldWalletExcludesEligibleSibling(publisher: TripleStoreAsyncLiftPublisher) {
    const siblingId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
      contextGraphId: 'catalog-guard-independent-sibling',
      intentKey: `sha256:${'cd'.repeat(32)}`,
    }));
    expect(await publisher.getStatus(siblingId)).toMatchObject({ status: 'accepted' });
    // Same queue and eligible job: only the proof-bound wallet must be excluded.
    expect(await publisher.claimNext('wallet-1')).toBeNull();
    expect(await publisher.claimNext('wallet-2')).toMatchObject({
      jobId: siblingId, status: 'claimed', claim: { walletId: 'wallet-2' },
    });
  }

  it('retries a typed unavailable proof only before dispatch, retaining the same job', async () => {
    const h = createAsyncLift2270Harness();
    const { stage } = createStoreRejectionFixtures(h);
    const attempts = { n: 0 };
    let writeAhead = 0;
    let sends = 0;
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          attempts.n += 1;
          if (attempts.n === 1) throw catalogProofUnavailable();
          await input.publishOptions.onBeforeBroadcast?.({ txHash: TX_HASH, nonce: 7, operationKind: 'create' });
          writeAhead += 1;
          sends += 1; // Deterministic adapter send seam; no network or signing.
          const confirmed = confirmedPublishResult();
          return { ...confirmed, onChainResult: { ...confirmed.onChainResult, txHash: TX_HASH } };
        },
      },
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const failed = expectCatalogFailure(await publisher.processNext('wallet-1'));
    expect(failed.failure).toMatchObject({ code: 'authority_unavailable', failedFromState: 'validated' });
    expect(failed.timestamps.nextRetryAt).toEqual(expect.any(Number));
    expect(failed.broadcast).toBeUndefined();
    expect({ writeAhead, sends }).toEqual({ writeAhead: 0, sends: 0 });
    h.advance(10_000);
    expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
    expect(attempts.n).toBe(2);
    expect({ writeAhead, sends }).toEqual({ writeAhead: 1, sends: 1 });
  });

  it.each(['broadcast', 'included'] as const)(
    'keeps real %s transaction evidence despite a later typed unavailable proof', async (state) => {
      const h = createAsyncLift2270Harness();
      const { stage } = createStoreRejectionFixtures(h);
      let attempts = 0;
      let include: (() => Promise<void>) | undefined;
      const publisher = h.createPublisher({
        ...RETRY_LANE,
        knowledgeAssetVmPublishHandler: {
          execute: async (input) => {
            attempts += 1;
            await input.publishOptions.onBeforeBroadcast?.({ txHash: TX_HASH, nonce: 7, operationKind: 'create' });
            await include?.();
            throw catalogProofUnavailable();
          },
        },
      });
      await stage();
      const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
      if (state === 'included') include = () => publisher.update(jobId, 'included', {
        broadcast: { txHash: TX_HASH, walletId: 'wallet-1' },
        inclusion: { txHash: TX_HASH, blockNumber: 42 },
      });
      const processed = await publisher.processNext('wallet-1');
      expect(processed).toMatchObject({ jobId, status: state, broadcast: { txHash: TX_HASH, walletId: 'wallet-1' } });
      if (state === 'included') expect(processed).toHaveProperty('inclusion.txHash', TX_HASH);
      expect(processed?.timestamps.nextRetryAt).toBeUndefined();
      expect(await publisher.recover()).toBe(0);
      h.advance(10_000);
      expect(await publisher.processNext('wallet-2')).toBeNull();
      await expectHeldWalletExcludesEligibleSibling(publisher);
      expect(await publisher.getStatus(jobId)).toMatchObject({ status: state, broadcast: { txHash: TX_HASH, walletId: 'wallet-1' } });
      expect(attempts).toBe(1);
    },
  );

  it.each([
    ['unknown site', () => catalogProofUnavailable('unregistered-proof-site')],
    ['permanent cause', () => catalogProofUnavailable('finalized-proof', new Error('unsupported implementation'))],
    ['missing site', () => withCode('Catalog proof refused', { code: 'CATALOG_FLOOR_AUTHORITY_UNAVAILABLE', cause: exhaustedWithoutKeywords() })],
    ['missing code', () => withCode('Catalog proof refused', { site: 'finalized-proof', cause: exhaustedWithoutKeywords() })],
    ['missing cause', () => withCode('Catalog proof refused', { code: 'CATALOG_FLOOR_AUTHORITY_UNAVAILABLE', site: 'finalized-proof' })],
    ['transaction-bearing cause', () => catalogProofUnavailable('finalized-proof', txHashBearingKeywordless())],
    ['rewrapped cause', () => catalogProofUnavailable('finalized-proof', new Error('wrapped', { cause: exhaustedWithoutKeywords() }))],
    ...(['txHash', 'transactionHash', 'receipt'] as const).map((key) => [
      `outer ${key} evidence`, () => Object.assign(catalogProofUnavailable(), { [key]: TX_HASH }),
    ] as const),
    ...(['code', 'site', 'cause', 'txHash', 'transactionHash', 'receipt'] as const).map((key) => [
      `throwing ${key} accessor`,
      () => Object.defineProperty(catalogProofUnavailable(), key, { get() { throw new Error('hostile accessor'); } }),
    ] as const),
  ] as const)('does not automatically retry a marker with %s', async (_label, error) => {
    const h = createAsyncLift2270Harness();
    const { stage, failsOnceThenPublishes } = createStoreRejectionFixtures(h);
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      knowledgeAssetVmPublishHandler: failsOnceThenPublishes(error, attempts),
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const failed = expectCatalogFailure(await publisher.processNext('wallet-1'));
    expect(failed.timestamps.nextRetryAt).toBeUndefined();
    expect(failed.failure.code).not.toBe('authority_unavailable');
    h.advance(10_000);
    expect(await publisher.processNext('wallet-2')).toBeNull();
    expect((await publisher.getStatus(jobId))?.status).toBe('failed');
    expect(attempts.n).toBe(1);
  });

  it('does not let a typed unavailable proof bypass a failed write-ahead rollback', async () => {
    const h = createAsyncLift2270Harness();
    const { stage } = createStoreRejectionFixtures(h);
    const write = h.store.replaceSubjectAndInsert.bind(h.store);
    let armed = false;
    let rejectedRollback = false;
    let attempts = 0;
    h.store.flush = async () => { armed = true; throw schedulerBusy(); };
    h.store.replaceSubjectAndInsert = async (...args) => {
      if (armed && !rejectedRollback) {
        expect(args[2].find((quad) => quad.predicate === CONTROL_STATUS)?.object).toBe('"validated"');
        rejectedRollback = true;
        throw schedulerBusy();
      }
      return await write(...args);
    };
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          attempts += 1;
          try {
            await input.publishOptions.onBeforeBroadcast?.({ txHash: TX_HASH, nonce: 7, operationKind: 'create' });
          } catch {
            // Even a recognized error cannot override the remaining canonical tx carrier.
            throw catalogProofUnavailable();
          }
          throw new Error('unexpected successful write-ahead');
        },
      },
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const failed = expectCatalogFailure(await publisher.processNext('wallet-1'));
    expect(rejectedRollback).toBe(true);
    expect(failed.failure.failedFromState).toBe('broadcast');
    expect(failed.broadcast?.txHash).toBe(TX_HASH);
    expect(isHeldForChainProof(failed)).toBe(true);
    expect(failed.timestamps.nextRetryAt).toBeUndefined();
    h.advance(10_000);
    expect(await publisher.processNext('wallet-2')).toBeNull();
    await expectHeldWalletExcludesEligibleSibling(publisher);
    expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'failed', broadcast: { txHash: TX_HASH, walletId: 'wallet-1' } });
    expect(attempts).toBe(1);
  });
});

describe('GH#2945 isKnowledgeAssetPublishPreconditionFailure: the pre-send routing of a failed KA VM publish', () => {
  // The caller reports 'validated' (not 'broadcast') for these, so a message-keyed failure that was never
  // sent is not recorded as a possible transaction. No other suite pinned the message regexes.
  it.each([
    'the assertion is not finalized',
    'No quads in shared memory for the share',
    'the share has no private payload',
    'the asset is not a complete full share',
    'cannot recover the reservedKaId for this author',
    'seal binds a different merkle root',
  ])('routes "%s" to the pre-send state', (message) => {
    expect(isKnowledgeAssetPublishPreconditionFailure(new Error(message))).toBe(true);
  });

  it('routes a structured precondition code with none of those words', () => {
    expect(isKnowledgeAssetPublishPreconditionFailure(withCode('x', { code: 'PUBLISH_INTENT_STALE' }))).toBe(true);
    expect(isKnowledgeAssetPublishPreconditionFailure(
      withCode('x', { code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS' }),
    )).toBe(true);
    expect(isKnowledgeAssetPublishPreconditionFailure(unlistedAuthor())).toBe(true);
  });

  it('does not route a similar-looking code or the same words without the code', () => {
    expect(isKnowledgeAssetPublishPreconditionFailure(withCode('x', { code: 'RFC64_LEGACY_SWM_BOUNDARY' }))).toBe(false);
    expect(isKnowledgeAssetPublishPreconditionFailure(
      new Error('RFC-64 legacy SWM boundary retirement is in progress; retry promotion'),
    )).toBe(false);
  });

  it('reads strings without coercing unknown thrown objects', () => {
    expect(isKnowledgeAssetPublishPreconditionFailure('The assertion IS NOT FINALIZED')).toBe(true);
    expect(isKnowledgeAssetPublishPreconditionFailure({ message: 'No quads in shared memory' })).toBe(false);
    expect(isKnowledgeAssetPublishPreconditionFailure('transport exploded')).toBe(false);
  });

  it('does not route an unrelated failure or a null throw', () => {
    expect(isKnowledgeAssetPublishPreconditionFailure(new Error('transport exploded'))).toBe(false);
    expect(isKnowledgeAssetPublishPreconditionFailure(null)).toBe(false);
  });

  it('leaves a null-prototype throw unknown without invoking coercion', () => {
    expect(isKnowledgeAssetPublishPreconditionFailure(nullPrototypeThrow())).toBe(false);
  });
});

describe('GH#2945 mapExecutionFailure: the same decision as a pure function', () => {
  // The legacy text the mapper tests for timeout wording (NOT the publish mapper's own extraction).
  const legacyText = (error: unknown) => (error instanceof Error ? error.message : 'Unknown publication execution failure');
  const namesTimeout = (text: string) => /timeout|timed out/i.test(text);

  function countingClock() {
    const clock = { calls: 0, now: () => { clock.calls += 1; return 5_000 + clock.calls; } };
    return clock;
  }

  it.each(MAPPING_ROWS)('$name', (r) => {
    const clock = countingClock();
    const error = r.error();
    const input = {
      jobId: 'job-9',
      currentStatus: r.persisted,
      requestedOrigin: r.requested,
      error,
      evidence: r.evidence,
      now: clock.now,
    };

    if ('rejects' in r.expected) {
      expect(() => mapExecutionFailure(input)).toThrow(r.expected.rejects);
      return;
    }

    const failure = mapExecutionFailure(input);
    const policy = getLiftJobFailurePolicy(r.expected.code);

    expect(failure.failedFromState).toBe(r.expected.origin);
    expect(failure.code).toBe(r.expected.code);
    expect(failure.phase).toBe(policy.phase);
    expect(failure.mode).toBe(policy.mode);
    expect(failure.retryable).toBe(policy.retryable);
    expect(failure.resolution).toBe(policy.resolution);
    expect(failure.errorPayloadRef).toBe('urn:dkg:publisher:error:job-9');
    expect(failure.message).toBe(r.expected.message ?? hostOnlyRpcText(legacyText(error)));
    if (r.expected.timeout) {
      expect(failure.timeout).toEqual({ timeoutMs: 0, timeoutAt: 5_001, handling: 'check_chain_then_finalize_or_reset' });
    } else {
      expect(failure.timeout).toBeUndefined();
    }
    // The clock is read once, and only when a non-pre-send origin's legacy text names a timeout - even when
    // the publish mapper then drops the metadata (a permanent author refusal beats the timeout wording).
    const preSendOrigin = failure.failedFromState === 'claimed' || failure.failedFromState === 'validated';
    expect(clock.calls).toBe(!preSendOrigin && (r.expected.timeout || namesTimeout(legacyText(error))) ? 1 : 0);
  });

  it('reads the clock exactly once for a timeout wording whose metadata the publish mapper drops', () => {
    const clock = countingClock();

    const failure = mapExecutionFailure({
      jobId: 'job-9',
      currentStatus: 'broadcast',
      requestedOrigin: 'broadcast',
      error: withCode('timeout while selecting the author', { code: PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE }),
      now: clock.now,
    });

    expect(failure.code).toBe('authority_forbidden');
    expect(failure.timeout).toBeUndefined();
    expect(clock.calls).toBe(1);
  });

  it('the C lane needs the REPORTED origin to be claimed as well as the record (a combination the state machine cannot commit)', () => {
    const failure = mapExecutionFailure({
      jobId: 'job-9',
      currentStatus: 'claimed',
      requestedOrigin: 'validated',
      error: keyedExhaustedWithoutKeywords(),
      now: countingClock().now,
    });

    expect(failure).toMatchObject({ failedFromState: 'validated', code: 'validation_unknown' });
  });

  describe('origins production never reports (pinned as the current collapse)', () => {
    it('an included origin keeps its own state and its finality timeout', () => {
      const clock = countingClock();

      const failure = mapExecutionFailure({
        jobId: 'job-9',
        currentStatus: 'included',
        requestedOrigin: 'included',
        error: new Error('finality wait timed out'),
        now: clock.now,
      });

      expect(failure).toMatchObject({ failedFromState: 'included', code: 'finality_timeout' });
      expect(failure.timeout).toEqual({ timeoutMs: 0, timeoutAt: 5_001, handling: 'check_chain_then_finalize_or_reset' });
    });

    it('an included origin with no timeout wording is a confirmation mismatch', () => {
      const failure = mapExecutionFailure({
        jobId: 'job-9',
        currentStatus: 'included',
        requestedOrigin: 'included',
        error: new Error('receipt is odd'),
        now: countingClock().now,
      });

      expect(failure).toMatchObject({ failedFromState: 'included', code: 'confirmation_mismatch' });
    });

    it.each(['accepted', 'finalized', 'failed'] as const)('a reported %s origin is recorded as a broadcast failure', (requested) => {
      const failure = mapExecutionFailure({
        jobId: 'job-9',
        currentStatus: 'broadcast',
        requestedOrigin: requested,
        error: new Error('transport exploded'),
        now: countingClock().now,
      });

      expect(failure).toMatchObject({ failedFromState: 'broadcast', code: 'rpc_unavailable' });
    });
  });
});

describe('OT-RFC-76: an author missing from the graph publisher list, at the real queued execution boundary', () => {
  const h = createAsyncLift2270Harness();
  const { stage } = createStoreRejectionFixtures(h);

  beforeEach(() => h.reset());

  it('retries the job once, from validated, and then fails it for good, with no transaction evidence', async () => {
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      knowledgeAssetVmPublishHandler: {
        execute: async () => {
          attempts.n += 1;
          throw unlistedAuthor();
        },
      },
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    // Before OT-RFC-76 registered the code, this was recorded from broadcast as a retryable
    // `rpc_unavailable`, a transport diagnosis for a job that no retry can publish.
    const first = expectFailed(await publisher.processNext('wallet-1'));
    expect(first.failure).toMatchObject({
      failedFromState: 'validated',
      code: 'authority_unavailable',
      retryable: true,
      resolution: 'reset_to_accepted',
    });
    expect(first.failure.message).toBe(unlistedAuthor().message);
    expect(first.timestamps.nextRetryAt).toEqual(expect.any(Number));

    h.advance(10_000);
    const second = expectFailed(await publisher.processNext('wallet-1'));
    expect(second.jobId).toBe(jobId);
    expect(second.retries).toMatchObject({ retryCount: 1, lastRetryReason: 'authority_unavailable' });
    expect(second.failure).toMatchObject({
      failedFromState: 'validated',
      code: 'authority_forbidden',
      retryable: false,
      resolution: 'fail_job',
    });
    expect(attempts.n).toBe(2);
    expect((await publisher.getStatus(jobId))?.broadcast).toBeUndefined();
  });

  it('publishes on the retry once the author is listed where the gate is read', async () => {
    const attempts = { n: 0 };
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          attempts.n += 1;
          if (attempts.n === 1) throw unlistedAuthor();
          await input.publishOptions.onBeforeBroadcast?.({ txHash: TX_HASH, nonce: 7, operationKind: 'create' });
          const confirmed = confirmedPublishResult();
          return { ...confirmed, onChainResult: { ...confirmed.onChainResult, txHash: TX_HASH } };
        },
      },
    });
    await stage();
    const jobId = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());

    expect(expectFailed(await publisher.processNext('wallet-1')).failure.code).toBe('authority_unavailable');
    h.advance(10_000);
    expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
    expect(attempts.n).toBe(2);
  });

  it('fails a refusal for good when the job has no retry left, or was just retried after one', () => {
    const input = { jobId: 'job-9', currentStatus: 'validated', requestedOrigin: 'validated', error: unlistedAuthor(), now: () => 5_000 } as const;
    expect(mapExecutionFailure({ ...input, retries: { retryCount: 0, maxRetries: 10 } }).code).toBe('authority_unavailable');
    expect(mapExecutionFailure({ ...input, retries: { retryCount: 3, maxRetries: 10, lastRetryReason: 'rpc_unavailable' } }).code)
      .toBe('authority_unavailable');
    expect(mapExecutionFailure({ ...input, retries: { retryCount: 1, maxRetries: 10, lastRetryReason: 'authority_unavailable' } }).code)
      .toBe('authority_forbidden');
    expect(mapExecutionFailure({ ...input, retries: { retryCount: 0, maxRetries: 0 } }).code).toBe('authority_forbidden');
    // The node's own refusal of a non-custodial author stays terminal at once.
    const notCustodial = withCode('no custodial key', { code: PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE });
    expect(mapExecutionFailure({ ...input, error: notCustodial, retries: { retryCount: 0, maxRetries: 10 } }).code)
      .toBe('authority_forbidden');
  });
});
