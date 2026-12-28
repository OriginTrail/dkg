import { describe, it, expect, vi } from 'vitest';
import { ValidatedRpcEndpoint } from '../src/validated-rpc-endpoint.js';
import { RpcFailoverClient } from '../src/rpc-failover-client.js';

describe('write transport endpoint validation (#1455)', () => {
  it.each(['populate', 'broadcast', 'receipt'] as const)('rejects an invalid endpoint before %s I/O', async (phase) => {
    const error = Object.assign(new Error('endpoint chain mismatch'), { code: 'RPC_CHAIN_ID_MISMATCH' });
    const send = vi.fn(async () => { throw error; });
    const populateTransaction = vi.fn(async () => ({}));
    const prepareForSigning = vi.fn(async () => ({}));
    const provider = { send, broadcastTransaction: vi.fn(), getTransactionReceipt: vi.fn() };
    const client = new RpcFailoverClient(
      () => [new ValidatedRpcEndpoint(provider as never, 'https://invalid-chain.example', 31337n)],
      () => 'evm:31337', { prepareForSigning },
    );
    const contract = { connect: () => ({ write: { populateTransaction } }) };
    const signer = { connect: () => ({}) };
    const result = phase === 'populate' ? client.prepareTransaction(contract as never, 'write', [], signer as never, 'test')
      : phase === 'broadcast' ? client.broadcast('0xsigned', '0xhash', 'test')
      : client.getReceipt('0xhash');
    await expect(result).rejects.toBe(error);
    expect(send).toHaveBeenCalledOnce();
    expect(populateTransaction).not.toHaveBeenCalled();
    expect(prepareForSigning).not.toHaveBeenCalled();
    expect(provider.broadcastTransaction).not.toHaveBeenCalled();
    expect(provider.getTransactionReceipt).not.toHaveBeenCalled();
  });
});
