/**
 * Wire-contract coverage for the shared NO_FUNDED_PUBLISHER_WALLET classifier +
 * response body. Both publish error surfaces consume these helpers — the
 * `/vm/publish` route catch (knowledge-assets.ts) and the top-level daemon
 * handler (lifecycle.ts), which any rethrowing route can hit. Centralizing +
 * pinning this here means a
 * regression that drops a branch, changes the status code, or omits the
 * structured `code` for either route shows up as a failing unit test rather
 * than only on a live publish.
 */

import { describe, expect, it } from 'vitest';
import { PCA_FUNDING_UNKNOWN_CODE, PCA_FUNDING_UNKNOWN_MESSAGE } from '@origintrail-official/dkg-core';
import { PcaFundingUnknownError } from '@origintrail-official/dkg-chain/dist/evm-adapter-errors.js';
import {
  isNoFundedPublisherWalletLike,
  noFundedPublisherWalletBody,
  respondWithDaemonError,
} from '../src/daemon/http-utils.js';
import { buildAutoRegisterFailureBody } from '../src/daemon/routes/shared-assertion-helpers.js';

const FUNDS_MESSAGE =
  'No operational wallet has enough funds to publish to Verifiable Memory — fund a wallet and retry.';

/** Minimal ServerResponse stand-in capturing what jsonResponse writes
 *  (writeHead(status, headers) + end(body)). */
function mockRes(): any {
  return {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    writeHead(status: number, headers?: Record<string, string>) {
      this.statusCode = status;
      if (headers) Object.assign(this.headers, headers);
      this.headersSent = true;
      return this;
    },
    setHeader(k: string, v: string) { this.headers[k] = v; },
    end(s?: string) { this.body = s; this.writableEnded = true; },
  };
}

describe('isNoFundedPublisherWalletLike', () => {
  it('matches the structured code (code-first)', () => {
    expect(isNoFundedPublisherWalletLike(Object.assign(new Error('whatever'), { code: 'NO_FUNDED_PUBLISHER_WALLET' }))).toBe(true);
  });

  it('matches the message marker when .code is dropped by a re-wrap', () => {
    expect(isNoFundedPublisherWalletLike(new Error(FUNDS_MESSAGE))).toBe(true);
  });

  it('does NOT match unrelated errors', () => {
    expect(isNoFundedPublisherWalletLike(new Error('insufficient funds for gas'))).toBe(false);
    expect(isNoFundedPublisherWalletLike(Object.assign(new Error('x'), { code: 'CALL_EXCEPTION' }))).toBe(false);
    expect(isNoFundedPublisherWalletLike(undefined)).toBe(false);
    expect(isNoFundedPublisherWalletLike(null)).toBe(false);
  });
});

describe('noFundedPublisherWalletBody', () => {
  it('returns the structured { code, error } the UI keys on', () => {
    expect(noFundedPublisherWalletBody(FUNDS_MESSAGE)).toEqual({
      code: 'NO_FUNDED_PUBLISHER_WALLET',
      error: FUNDS_MESSAGE,
    });
  });
});

// This is the lifecycle/top-level handler contract that rethrowing publish
// routes depend on — exercised here directly so a regression that drops the
// funds branch or changes the status/code fails.
describe('respondWithDaemonError', () => {
  it('maps NO_FUNDED_PUBLISHER_WALLET (code) to HTTP 400 { code, error }', () => {
    const res = mockRes();
    respondWithDaemonError(res, Object.assign(new Error(FUNDS_MESSAGE), { code: 'NO_FUNDED_PUBLISHER_WALLET' }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ code: 'NO_FUNDED_PUBLISHER_WALLET', error: FUNDS_MESSAGE });
  });

  it('maps the funds error by message marker (code dropped by a re-wrap) to 400 { code }', () => {
    const res = mockRes();
    respondWithDaemonError(res, new Error(FUNDS_MESSAGE));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('NO_FUNDED_PUBLISHER_WALLET');
  });

  it('maps an unrelated error to 500 (not masked as a funds error)', () => {
    const res = mockRes();
    respondWithDaemonError(res, new Error('database connection lost'));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).code).toBeUndefined();
  });

  it('only treats a typed preflight fee rejection as retryable', () => {
    const res = mockRes();
    respondWithDaemonError(res, { code: 'FEE_CAP_BELOW_BASE_FEE' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('12');
    expect(JSON.parse(res.body)).toMatchObject({ code: 'FEE_CAP_BELOW_BASE_FEE', retryable: true });
    const revert = mockRes();
    respondWithDaemonError(revert, new Error('FEE_CAP_BELOW_BASE_FEE'));
    expect(revert.statusCode).toBe(500);
  });

  it('maps a rethrown PCA funding unknown to a sanitized retryable 503', () => {
    const res = mockRes();
    respondWithDaemonError(res, Object.assign(new Error('private RPC endpoint failed'), {
      code: 'PCA_FUNDING_UNKNOWN', readCode: 'RPC_ENDPOINTS_EXHAUSTED',
    }));
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body)).toEqual({
      code: 'PCA_FUNDING_UNKNOWN',
      error: 'PCA funding verification is inconclusive; retry when chain reads recover.',
      retryable: true,
    });
  });

  it('shares the actual chain error contract while hiding its private read cause', () => {
    const res = mockRes();
    const error = new PcaFundingUnknownError('PRIVATE_ENDPOINT_URL');
    expect(error.code).toBe(PCA_FUNDING_UNKNOWN_CODE);
    expect(error.message).toBe(PCA_FUNDING_UNKNOWN_MESSAGE);
    respondWithDaemonError(res, error);
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body)).toEqual({
      code: PCA_FUNDING_UNKNOWN_CODE, error: PCA_FUNDING_UNKNOWN_MESSAGE, retryable: true,
    });
    expect(res.body).not.toContain('PRIVATE_ENDPOINT_URL');
  });

  it('does not down-classify a genuine CALL_EXCEPTION revert to retryable', () => {
    const res = mockRes();
    respondWithDaemonError(res, Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' }));
    expect(res.statusCode).toBe(500);
  });

  it('is a no-op once the response has already been sent', () => {
    const res = mockRes();
    res.writableEnded = true;
    respondWithDaemonError(res, new Error(FUNDS_MESSAGE));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBeUndefined();
  });
});

describe('buildAutoRegisterFailureBody', () => {
  const CG = 'skills-catalog';

  it('propagates the code AND the PRIMARY-wallet funding hint for a NO_FUNDED-coded registration error', () => {
    // The real InsufficientPublisherFundsError message ("No operational wallet
    // has enough funds…") contains neither "insufficient funds" nor the literal
    // code, so the hint must be driven by the code/marker, not just message text.
    const err = Object.assign(
      new Error('No operational wallet has enough funds to publish to Verifiable Memory — fund a wallet.'),
      { code: 'NO_FUNDED_PUBLISHER_WALLET' },
    );
    const body = buildAutoRegisterFailureBody(CG, err);
    expect(body.code).toBe('NO_FUNDED_PUBLISHER_WALLET');
    expect(body.error).toContain('could not be auto-registered on-chain');
    expect(body.error).toContain('PRIMARY operational wallet');
    expect(body.error).toContain('fund it (native gas + TRAC)');
  });

  it('adds the funding hint for a raw native-gas "insufficient funds" error (no code key)', () => {
    const body = buildAutoRegisterFailureBody(CG, new Error('insufficient funds for intrinsic transaction cost'));
    expect('code' in body).toBe(false);
    expect(body.error).toContain('PRIMARY operational wallet');
  });

  it('omits the code key and the hint for a generic registration error (trailing period preserved once)', () => {
    const body = buildAutoRegisterFailureBody(CG, new Error('RPC timeout.'));
    expect('code' in body).toBe(false);
    expect(body.error).not.toContain('PRIMARY operational wallet');
    expect(body.error.endsWith('RPC timeout.')).toBe(true);
  });
});
