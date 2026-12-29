import { describe, expect, it } from 'vitest';
import {
  isPermanentAuthorCapabilityFailure,
  mapPublishExceptionToLiftJobFailure,
  mapPublishResultToLiftJobSuccess,
} from '../src/async-lift-publish-result.js';
import { QuorumUnmetError } from '../src/ack-errors.js';

describe('async lift publish result mapping', () => {
  it('maps tentative canonical publish into included LiftJob state', () => {
    const mapped = mapPublishResultToLiftJobSuccess({
      walletId: 'wallet-1',
      publicByteSize: 123,
      publishResult: {
        kaId: 1n,
        ual: 'did:dkg:mock:31337/0xabc/1',
        merkleRoot: new Uint8Array([0xab, 0xcd]),
        kaManifest: [],
        status: 'tentative',
        onChainResult: {
          batchId: 7n,
          startKAId: 1n,
          endKAId: 1n,
          txHash: '0xabc',
          blockNumber: 10,
          blockTimestamp: 1700000000,
          publisherAddress: '0x1111111111111111111111111111111111111111',
        },
      },
    });

    expect(mapped.status).toBe('included');
    expect(mapped.broadcast.txHash).toBe('0xabc');
    expect(mapped.broadcast.walletId).toBe('wallet-1');
    expect(mapped.broadcast.merkleRoot).toBe('0xabcd');
    expect(mapped.broadcast.publicByteSize).toBe(123);
    expect(mapped.inclusion.txHash).toBe('0xabc');
    expect(mapped.inclusion.blockNumber).toBe(10);
    expect(mapped.inclusion.blockTimestamp).toBe(1700000000);
    expect(mapped.finalization).toBeUndefined();
  });

  it('maps confirmed canonical publish into finalized LiftJob state', () => {
    const mapped = mapPublishResultToLiftJobSuccess({
      walletId: 'wallet-1',
      publishResult: {
        kaId: 1n,
        ual: 'did:dkg:mock:31337/0xabc/1',
        merkleRoot: new Uint8Array([0xab, 0xcd]),
        kaManifest: [],
        status: 'confirmed',
        onChainResult: {
          batchId: 7n,
          startKAId: 1n,
          endKAId: 1n,
          txHash: '0xabc',
          blockNumber: 10,
          blockTimestamp: 1700000000,
          publisherAddress: '0x1111111111111111111111111111111111111111',
        },
      },
    });

    expect(mapped.status).toBe('finalized');
    expect(mapped.finalization?.ual).toBe('did:dkg:mock:31337/0xabc/1');
    expect(mapped.finalization?.batchId).toBe('7');
    expect(mapped.finalization?.startKAId).toBe('1');
    expect(mapped.finalization?.endKAId).toBe('1');
    expect(mapped.finalization?.publisherAddress).toBe('0x1111111111111111111111111111111111111111');
  });

  it('says on the finalized LiftJob why the shares that were to be cleared are still there, in a bounded text', () => {
    const jobAfter = (sharedMemoryClearError?: string) => mapPublishResultToLiftJobSuccess({
      walletId: 'wallet-1',
      publishResult: {
        kaId: 1n, ual: 'did:dkg:mock:31337/0xabc/1', merkleRoot: new Uint8Array([0xab, 0xcd]), kaManifest: [], status: 'confirmed',
        onChainResult: { batchId: 7n, txHash: '0xabc', blockNumber: 10, blockTimestamp: 1700000000, publisherAddress: '0x1111111111111111111111111111111111111111' },
        ...(sharedMemoryClearError ? { sharedMemoryClearError } : {}),
      },
    });

    expect(jobAfter('another publish is open')).toMatchObject({ status: 'finalized', finalization: { sharedMemoryClearError: 'another publish is open' } });
    expect(jobAfter('x '.repeat(5_000)).finalization?.sharedMemoryClearError?.length).toBeLessThanOrEqual(512);
    expect(jobAfter().finalization).not.toHaveProperty('sharedMemoryClearError');
  });

  it('maps tentative canonical publish without chain details into local finalized LiftJob state', () => {
    const mapped = mapPublishResultToLiftJobSuccess({
      walletId: 'wallet-1',
      publishResult: {
        kaId: 0n,
        ual: 'did:dkg:mock:31337/0xabc/t1',
        merkleRoot: new Uint8Array([0xab, 0xcd]),
        kaManifest: [],
        status: 'tentative',
      },
    });

    expect(mapped.status).toBe('finalized');
    expect(mapped.broadcast).toBeUndefined();
    expect(mapped.inclusion).toBeUndefined();
    expect(mapped.finalization).toEqual({
      mode: 'local',
      ual: 'did:dkg:mock:31337/0xabc/t1',
    });
  });

  it('rejects failed canonical publish results in the success mapper', () => {
    expect(() =>
      mapPublishResultToLiftJobSuccess({
        walletId: 'wallet-1',
        publishResult: {
          kaId: 1n,
          ual: 'did:dkg:mock:31337/0xabc/1',
          merkleRoot: new Uint8Array([0xab, 0xcd]),
          kaManifest: [],
          status: 'failed',
          onChainResult: {
            batchId: 7n,
            txHash: '0xabc',
            blockNumber: 10,
            blockTimestamp: 1700000000,
            publisherAddress: '0x1111111111111111111111111111111111111111',
          },
        },
      }),
    ).toThrow('Async lift publish result cannot map failed canonical publish into success state');
  });

  it('classifies submit timeout exceptions as retryable broadcast failures', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('RPC submit timed out after 30s'),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:submit-timeout',
      timeout: {
        timeoutMs: 30_000,
        timeoutAt: 123,
        handling: 'check_chain_then_finalize_or_reset',
      },
    });

    expect(failure.code).toBe('tx_submit_timeout');
    expect(failure.phase).toBe('broadcast');
    expect(failure.retryable).toBe(true);
    expect(failure.timeout).toEqual({
      timeoutMs: 30_000,
      timeoutAt: 123,
      handling: 'check_chain_then_finalize_or_reset',
    });
  });

  it('classifies typed ACK quorum failures separately from RPC outages', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new QuorumUnmetError({ collected: 2, required: 3, dialled: 2 }),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:quorum-unmet',
    });

    expect(failure.code).toBe('quorum_unmet');
    expect(failure.retryable).toBe(true);
    expect(failure.resolution).toBe('reset_to_accepted');
  });

  it('recognizes a rewrapped quorum failure from its legacy message', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('QuorumUnmetError(collected=0/3, dialled=0)'),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:rewrapped-quorum-unmet',
    });

    expect(failure.code).toBe('quorum_unmet');
    expect(failure.retryable).toBe(true);
    expect(failure.resolution).toBe('reset_to_accepted');
  });

  it('keeps broadcast failure precedence explicit when markers overlap', () => {
    const authorFailure = mapPublishExceptionToLiftJobFailure({
      error: Object.assign(
        new Error('cannot re-sign UpdateAuthorAttestation: no operational wallet has enough funds'),
        { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' },
      ),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:precedence-author',
    });
    expect(authorFailure.code).toBe('authority_forbidden');

    const walletFailure = mapPublishExceptionToLiftJobFailure({
      error: Object.assign(
        new Error('No operational wallet has enough funds; QuorumUnmetError(collected=0/3, dialled=0)'),
        { code: 'NO_FUNDED_PUBLISHER_WALLET' },
      ),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:precedence-wallet',
    });
    expect(walletFailure.code).toBe('insufficient_funds');

    const quorumFailure = mapPublishExceptionToLiftJobFailure({
      error: new QuorumUnmetError({
        collected: 0,
        required: 3,
        dialled: 0,
        legacyMessage: 'insufficient funds while collecting ACKs',
      }),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:precedence-quorum',
    });
    expect(quorumFailure.code).toBe('quorum_unmet');
  });

  it.each([
    ['PUBLISH_AUTHOR_NOT_CUSTODIAL', 'authority_forbidden', false],
    ['NO_FUNDED_PUBLISHER_WALLET', 'insufficient_funds', true],
  ] as const)('records the %s failure without evaluating a later rule that would throw', (code, expected, retryable) => {
    // The quorum rule uses `instanceof`, which runs this trap. The rules stop
    // at the first match, so an error the author or wallet rule already owns
    // must still be recorded.
    const hostile = new Proxy({ code }, {
      getPrototypeOf() { throw new Error('boom'); },
    });

    const failure = mapPublishExceptionToLiftJobFailure({
      error: hostile,
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:hostile-prototype',
    });

    expect(failure.code).toBe(expected);
    expect(failure.retryable).toBe(retryable);
  });

  it('drops submit-timeout metadata from a quorum failure with legacy timeout text', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new QuorumUnmetError({
        collected: 2,
        required: 3,
        dialled: 3,
        legacyMessage: 'storage_ack_timeout: only 2/3 ACKs received',
      }),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:quorum-timeout',
      timeout: {
        timeoutMs: 30_000,
        timeoutAt: 123,
        handling: 'check_chain_then_finalize_or_reset',
      },
    });

    expect(failure.code).toBe('quorum_unmet');
    expect(failure.retryable).toBe(true);
    expect(failure.timeout).toBeUndefined();
  });

  it('classifies a NO_FUNDED_PUBLISHER_WALLET error as insufficient_funds (bounded retry, never rpc_unavailable)', () => {
    // The funded-wallet-selection error message intentionally does NOT contain
    // the literal "insufficient funds" substring; without code-based
    // recognition it would fall through to the rpc_unavailable default and
    // re-run an unfundable job as a transport failure. As insufficient_funds it
    // is retried on the bounded lane, by a wallet that can pay (#3591).
    const err = Object.assign(
      new Error('No operational wallet has enough funds to publish to Verifiable Memory — fund a wallet and retry.'),
      { code: 'NO_FUNDED_PUBLISHER_WALLET' },
    );
    const failure = mapPublishExceptionToLiftJobFailure({
      error: err,
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:no-funded-wallet',
    });

    expect(failure.code).toBe('insufficient_funds');
    expect(failure.resolution).toBe('reset_to_accepted');
  });

  it('classifies a revert that mentions funds as tx_reverted, never the retried insufficient_funds (#3591)', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('execution reverted: insufficient funds'),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:funds-revert',
    });

    expect(failure.code).toBe('tx_reverted');
    expect(failure.retryable).toBe(false);
  });

  it('classifies inconclusive PCA funding as retryable RPC unavailability', () => {
    const err = Object.assign(new Error('PCA funding verification is inconclusive; retry when chain reads recover.'), {
      code: 'PCA_FUNDING_UNKNOWN',
    });
    const failure = mapPublishExceptionToLiftJobFailure({
      error: err,
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:pca-funding-unknown',
    });
    expect(failure.code).toBe('rpc_unavailable');
    expect(failure.retryable).toBe(true);
  });

  it('classifies PUBLISH_AUTHOR_NOT_CUSTODIAL as a TERMINAL authority_forbidden failure (not retryable)', () => {
    // GH#1786: the async worker discovers mid-publish that it cannot re-sign this author's
    // UpdateAuthorAttestation. That is PERMANENT — before this mapping it fell through to the
    // retryable rpc_unavailable default and the queue reset a job that can never finalize,
    // the same forever-retry trap #1013/#1121 fixed for unfundable publishes.
    const err = Object.assign(
      new Error(
        'cannot re-sign UpdateAuthorAttestation for author 0xA32f1cc125401B55911678847426759094055B2d — '
        + 'no custodial key on file and it is not the publisher EOA.',
      ),
      { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' },
    );
    const failure = mapPublishExceptionToLiftJobFailure({
      error: err,
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:author-not-custodial',
    });

    expect(failure.code).toBe('authority_forbidden');
    expect(failure.retryable).toBe(false);
    expect(failure.resolution).toBe('fail_job');
    // 'validation' even though this mapper only sees the broadcast origin: `phase` names the
    // CONCERN that failed, not the state. Author capability is a validation concern wherever
    // it surfaces — the same way wallet_claim_timeout stays a 'broadcast' concern when raised
    // from 'accepted'. `failedFromState` is what says where the job stopped.
    expect(failure.phase).toBe('validation');
  });

  it('classifies a code-stripped non-custodial author error (message marker only) as terminal', () => {
    // Same robustness as the funds path below: a re-wrap can drop .code but keep the message.
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error(
        'publishFromFinalizedAssertion (update path): cannot re-sign UpdateAuthorAttestation for author 0xabc — '
        + 'no custodial key on file and it is not the publisher EOA.',
      ),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:author-not-custodial-nocode',
    });

    expect(failure.code).toBe('authority_forbidden');
    expect(failure.retryable).toBe(false);
    expect(failure.phase).toBe('validation');
  });

  it('classifies a code-stripped funds error (message marker only) as insufficient_funds from broadcast', () => {
    // A re-wrap could drop .code but preserve the message — the marker fallback
    // must still recognize it (mirrors the daemon + node-ui robustness).
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('No operational wallet has enough funds to publish to Verifiable Memory — fund a wallet and retry.'),
      failedFromState: 'broadcast',
      errorPayloadRef: 'urn:error:no-funded-wallet-msg',
    });

    expect(failure.code).toBe('insufficient_funds');
    expect(failure.phase).toBe('broadcast');
  });

  // GH#1786 — the ONE predicate behind three decisions: the failed-from STATE (no send
  // happened, so 'validated'), the failure code on that validated path, and the failure code
  // on the broadcast fallback. A drifted copy would change the outcome depending on where the
  // error surfaced, so it is pinned directly here as well as through each call site.
  describe('isPermanentAuthorCapabilityFailure', () => {
    it('recognizes the coded refusal and the code-stripped message', () => {
      expect(isPermanentAuthorCapabilityFailure(
        Object.assign(new Error('wrapped and reworded'), { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' }),
      )).toBe(true);
      expect(isPermanentAuthorCapabilityFailure(
        new Error('publishFromFinalizedAssertion (update path): cannot re-sign UpdateAuthorAttestation for author 0xabc'),
      )).toBe(true);
    });

    it('does not claim unrelated publish failures', () => {
      expect(isPermanentAuthorCapabilityFailure(new Error('RPC submit timed out after 30s'))).toBe(false);
      expect(isPermanentAuthorCapabilityFailure(
        new Error('No operational wallet has enough funds to publish to Verifiable Memory'),
      )).toBe(false);
    });

    it('is throw-safe on hostile error values', () => {
      // This predicate now gates a failure-RECORDING path (the failed-from state), not just
      // classification, so an error whose `.code` getter throws — or which is not an Error at
      // all — must not blow up mid-record. Centralizing on the guarded fact reader is what
      // gives the state decision this property; its previous inline copy read `.code` raw.
      const hostile = { get code(): never { throw new Error('boom'); }, message: 'x' };
      expect(() => isPermanentAuthorCapabilityFailure(hostile)).not.toThrow();
      expect(isPermanentAuthorCapabilityFailure(hostile)).toBe(false);
      expect(isPermanentAuthorCapabilityFailure(Object.create(null))).toBe(false);
      expect(isPermanentAuthorCapabilityFailure(undefined)).toBe(false);
      expect(isPermanentAuthorCapabilityFailure(null)).toBe(false);
      // ...and still recognizes it when only a hostile-ish shape carries the marker.
      expect(isPermanentAuthorCapabilityFailure(
        { message: 'cannot re-sign UpdateAuthorAttestation for author 0xabc' },
      )).toBe(true);
    });

    it('decides the broadcast failure code for every error shape', () => {
      // The broadcast mapper asks this predicate instead of repeating its checks. Whatever
      // it accepts must fail the job terminally from 'broadcast'; whatever it rejects must
      // not be reported as an authority failure.
      const hostile = { get code(): never { throw new Error('boom'); }, message: 'x' };
      const shapes: unknown[] = [
        Object.assign(new Error('wrapped and reworded'), { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' }),
        new Error('publishFromFinalizedAssertion (update path): cannot re-sign UpdateAuthorAttestation for author 0xabc'),
        { message: 'cannot re-sign UpdateAuthorAttestation for author 0xabc' },
        new Error('connection reset by peer'),
        new Error('No operational wallet has enough funds to publish to Verifiable Memory'),
        hostile,
        Object.create(null),
        undefined,
        null,
      ];
      const authorityFailures = shapes.map((error) => mapPublishExceptionToLiftJobFailure({
        error,
        failedFromState: 'broadcast',
        errorPayloadRef: 'urn:error:author-predicate-agreement',
      }).code === 'authority_forbidden');

      expect(authorityFailures).toEqual(shapes.map((error) => isPermanentAuthorCapabilityFailure(error)));
      expect(authorityFailures).toEqual([true, true, true, false, false, false, false, false, false]);
    });
  });

  it('classifies confirmation mismatches on included jobs', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('confirmation mismatch detected'),
      failedFromState: 'included',
      errorPayloadRef: 'urn:error:confirmation-mismatch',
    });

    expect(failure.code).toBe('confirmation_mismatch');
    expect(failure.phase).toBe('confirmation');
    expect(failure.retryable).toBe(false);
  });

  it('falls back to a terminal confirmation failure for unknown included-phase errors', () => {
    const failure = mapPublishExceptionToLiftJobFailure({
      error: new Error('unexpected included-phase issue'),
      failedFromState: 'included',
      errorPayloadRef: 'urn:error:unknown-included',
    });

    expect(failure.code).toBe('confirmation_mismatch');
    expect(failure.phase).toBe('confirmation');
    expect(failure.retryable).toBe(false);
  });

});
