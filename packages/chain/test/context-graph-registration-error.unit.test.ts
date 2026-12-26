// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { ChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import {
  classifyContextGraphRegistrationFailure,
  markContextGraphRegistrationNotSubmitted,
  nameRefusedRegistrationWallet,
} from '../src/context-graph-registration-error.js';
import { RemoteSignerError } from '../src/remote-signer-errors.js';
import { isTransactionNotSubmitted, markTransactionNotSubmitted } from '../src/transaction-submission.js';

describe('Context Graph registration failure classification', () => {
  it.each([
    Object.assign(new Error('reverted'), { code: 'CALL_EXCEPTION' }),
    Object.assign(new Error('mined revert'), { receipt: { status: 0 } }),
    new ChainRpcTransportError('RPC_TIMEOUT', 'pre-submission timeout'),
    markContextGraphRegistrationNotSubmitted(
      new ChainRpcTransportError('RPC_RECEIPT_LOOKUP_FAILED', 'approval receipt unavailable', {
        txHash: `0x${'ab'.repeat(32)}`,
      }),
    ),
  ])('classifies a proven non-registration outcome as definitive', (error) => {
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
  });

  it.each([
    new Error('unknown submission outcome'),
    // The nonce may be used by the registration itself: a second one would pay the deposit again.
    Object.assign(new Error('nonce has already been used'), { code: 'NONCE_EXPIRED' }),
    new ChainRpcTransportError('RPC_RECEIPT_LOOKUP_FAILED', 'receipt unavailable', {
      txHash: `0x${'cd'.repeat(32)}`,
    }),
    new ChainRpcTransportError('RPC_TIMEOUT', 'broadcast timeout', {
      txHash: `0x${'ef'.repeat(32)}`,
    }),
  ])('retains pending when registration may have been submitted', (error) => {
    expect(classifyContextGraphRegistrationFailure(error)).toBe('outcome-ambiguous');
  });

  it('classifies a failure raised before its transaction was sent as definitive, by that mark alone', () => {
    const refusal = new RemoteSignerError('REMOTE_SIGNER_REJECTED', 'Remote signer at unix:/s rejected eth_signTransaction: policy');
    expect(classifyContextGraphRegistrationFailure(refusal)).toBe('outcome-ambiguous');
    // The write path marks the error itself, out of sight of anything that serializes it.
    expect(markTransactionNotSubmitted(refusal)).toBe(refusal);
    expect(Object.keys(refusal)).not.toContain('transactionSubmitted');
    expect(classifyContextGraphRegistrationFailure(refusal)).toBe('definitive-failure');
    // A sealed error is left as it is, never wrapped, and keeps its outcome open.
    const sealed = Object.preventExtensions(new Error('sealed failure'));
    expect(markTransactionNotSubmitted(sealed)).toBe(sealed);
    expect(isTransactionNotSubmitted(sealed)).toBe(false);
    expect(classifyContextGraphRegistrationFailure(sealed)).toBe('outcome-ambiguous');
  });

  it('wraps a sealed preparatory failure in a typed pre-submission verdict', () => {
    const sealed = Object.preventExtensions(new Error('sealed approval failure'));
    const marked = markContextGraphRegistrationNotSubmitted(sealed);

    expect(marked).not.toBe(sealed);
    expect(marked).toMatchObject({
      message: sealed.message,
      cause: sealed,
      contextGraphRegistrationSubmitted: false,
    });
    expect(classifyContextGraphRegistrationFailure(marked)).toBe('definitive-failure');
  });
});

describe('the wallet a refused registration names', () => {
  const PAYER = '0x00000000000000000000000000000000000000a1';
  const refused = () => Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' });

  it('is on the same error, not in its text or its serialized form, and the verdict stays', () => {
    const error = refused();
    expect(nameRefusedRegistrationWallet(error, PAYER)).toBe(error);
    expect((error as { refusedWalletAddress?: string }).refusedWalletAddress).toBe(PAYER);
    expect(Object.keys(error)).not.toContain('refusedWalletAddress');
    expect(error.message).toBe('The node\'s primary wallet cannot pay for registering the Context Graph: insufficient funds for gas * price + value');
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
  });

  it('is left out of failures that are no refusal for funds, and of errors that cannot carry it', () => {
    const reverted = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    const sealed = Object.preventExtensions(refused());
    for (const error of [reverted, sealed, 'insufficient funds', undefined]) {
      const before = error instanceof Error ? error.message : error;
      expect(nameRefusedRegistrationWallet(error, PAYER)).toBe(error);
      expect(error instanceof Error ? error.message : error).toBe(before);
      expect((error as { refusedWalletAddress?: string } | undefined)?.refusedWalletAddress).toBeUndefined();
    }
    const readOnly = Object.defineProperty(refused(), 'message', { value: 'insufficient funds', writable: false });
    expect(nameRefusedRegistrationWallet(readOnly, PAYER)).toMatchObject({ message: 'insufficient funds', refusedWalletAddress: PAYER });
  });
});
