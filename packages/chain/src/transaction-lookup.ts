// SPDX-License-Identifier: Apache-2.0

import { RPC_READ_STALL_TIMEOUT_MS } from './evm-adapter-constants.js';
import { errorCode, errorMessage } from './evm-adapter-errors.js';
import type { RpcFailoverClient } from './rpc-failover-client.js';

/** The wallet's nonce is used by a mined transaction, which may be the refused one itself. */
export function isNonceTooLowError(err: unknown): boolean {
  return errorCode(err) === 'NONCE_EXPIRED' || /nonce too low|nonce has already been used/i.test(errorMessage(err));
}

/**
 * Does any endpoint hold this transaction, pending or mined? Asked when a send was refused for a
 * used nonce, which may be this transaction's own. Undefined when no endpoint answered in time: the
 * outcome is then unknown, never a failure.
 */
export async function endpointsHoldTransaction(client: Pick<RpcFailoverClient, 'read'>, txHash: string): Promise<boolean | undefined> {
  try {
    const found = await client.read('transaction lookup', (provider) => provider.getTransaction(txHash), {
      isEmptyResult: (value) => value === null,
      deadlineMs: Date.now() + 2 * RPC_READ_STALL_TIMEOUT_MS,
    });
    return found !== null;
  } catch {
    return undefined;
  }
}
