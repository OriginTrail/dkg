/// <reference lib="es2024.promise" />
import { withPhysicalWork } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import { ValidatedRpcEndpoint, ValidatedRpcEndpointPool } from '../src/validated-rpc-endpoint.js';
import { RpcFailoverClient } from '../src/rpc-failover-client.js';
import { withRpcRequestContext, activeRpcRequestContext, withOwnedRpcRequestContext } from '../src/rpc-request-transport.js';

const URL = 'https://rpc.example';

describe('validated RPC endpoints', () => {
  it('fences every failover endpoint to the sealed chain, independent of configured validation', async () => {
    const primary = { send: vi.fn(async () => '0x7a6a') };
    const backup = { send: vi.fn(async () => '0x7a69') };
    const endpoints = [primary, backup].map((provider, i) => new ValidatedRpcEndpoint(provider as never, URL + i));
    const client = new RpcFailoverClient(() => endpoints, () => 'evm');
    const snapshot = vi.fn(async (provider: unknown) => {
      if (provider === primary) return null;
      return { nonce: 9n, minted: false };
    });
    const read = () => client.read('snapshot', snapshot, { isEmptyResult: value => value == null });
    await expect(withRpcRequestContext({ expectedChainId: 31338n }, read)).resolves.toBeNull();
    await expect(withRpcRequestContext({ expectedChainId: 1n }, read)).rejects.toThrow();
    backup.send.mockRejectedValueOnce(Object.assign(new Error('network error'), { code: 'NETWORK_ERROR' }));
    await expect(withRpcRequestContext({ expectedChainId: 31338n }, read)).rejects.toThrow();
    expect(backup.send).toHaveBeenCalledWith('eth_chainId', []);
    expect(snapshot).not.toHaveBeenCalledWith(backup);
    backup.send.mockResolvedValue('0x7a6a');
    await expect(withRpcRequestContext({ expectedChainId: 31338n }, read)).resolves.toMatchObject({ nonce: 9n });
    const pinned = new ValidatedRpcEndpoint(primary as never, URL, 31338n);
    await expect(withRpcRequestContext({ expectedChainId: 31337n }, () => pinned.providerForRequest()))
      .rejects.toThrow('conflicts');
    expect(() => withRpcRequestContext({ expectedChainId: 1n }, () =>
      withOwnedRpcRequestContext({ expectedChainId: 2n }, read))).toThrow('Conflicting RPC');
    expect(activeRpcRequestContext().expectedChainId).toBeUndefined();
  });

  it('bypasses a warm validation, serves the eligible backup and refuses an all-mismatch pass', async () => {
    const primary = { send: vi.fn(async () => '0x7a69') };
    const backup = { send: vi.fn(async () => '0x7a69') };
    const endpoints = [primary, backup].map((provider, i) => new ValidatedRpcEndpoint(provider as never, URL + i, 31337n));
    await endpoints[0].providerForRequest();
    primary.send.mockResolvedValue('0x7a6a');
    const receipt = vi.fn(async (provider: unknown) => provider === backup ? { status: 'confirmed' } : null);
    const client = new RpcFailoverClient(() => endpoints, () => 'evm');
    const read = () => withRpcRequestContext({ expectedChainId: 31337n }, () => client.read('receipt', receipt));
    await expect(read()).resolves.toEqual({ status: 'confirmed' });
    expect(primary.send).toHaveBeenCalledTimes(2);
    expect(receipt).toHaveBeenCalledExactlyOnceWith(backup);
    backup.send.mockResolvedValue('0x7a6a');
    await expect(read()).rejects.toThrow();
    expect(receipt).toHaveBeenCalledTimes(1);
  });

  it('inherits the seal across ordinary and owned contexts and rejects conflicting children', () => {
    withRpcRequestContext({ expectedChainId: 31337n }, () => {
      expect(withRpcRequestContext({}, activeRpcRequestContext).expectedChainId).toBe(31337n);
      expect(withOwnedRpcRequestContext({ requestClass: 'foreground' }, activeRpcRequestContext).expectedChainId).toBe(31337n);
      expect(() => withRpcRequestContext({ expectedChainId: 31338n }, activeRpcRequestContext)).toThrow('Conflicting RPC');
    });
  });

  it('shares one validation per endpoint within the TTL and rechecks at its boundary', async () => {
    let now = 0;
    const send = vi.fn(async () => '0x7a69');
    const provider = { send };
    const endpoint = new ValidatedRpcEndpoint(provider as never, URL, 31337n, 100, () => now);
    await Promise.all([endpoint.providerForRequest(), endpoint.providerForRequest()]);
    expect(send).toHaveBeenCalledExactlyOnceWith('eth_chainId', []);
    now = 99;
    expect(await endpoint.providerForRequest()).toBe(provider);
    expect(send).toHaveBeenCalledTimes(1);
    now = 100;
    await endpoint.providerForRequest();
    expect(send).toHaveBeenCalledTimes(2);
    endpoint.invalidate();
    await endpoint.providerForRequest();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('keeps validation separate across endpoints and live pool rebinding', async () => {
    const a = { send: vi.fn(async () => '0x7a69') };
    const b = { send: vi.fn(async () => '0x7a69') };
    const pool = new ValidatedRpcEndpointPool(31337n);
    const first = pool.get(a as never, URL);
    expect(pool.get(a as never, URL)).toBe(first);
    await first.providerForRequest();
    await pool.get(b as never, URL).providerForRequest();
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(b.send).toHaveBeenCalledTimes(1);
    await pool.get(a as never, 'https://rebound.example').providerForRequest();
    expect(a.send).toHaveBeenCalledTimes(2);
    pool.invalidate();
    await pool.get(b as never, URL).providerForRequest();
    expect(b.send).toHaveBeenCalledTimes(2);
  });

  it('does not let an invalidated flight repopulate the endpoint cache', async () => {
    let finish!: (value: string) => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }))
      .mockResolvedValue('0x7a69');
    const endpoint = new ValidatedRpcEndpoint({ send } as never, URL, 31337n);
    const pending = endpoint.providerForRequest();
    const rejected = expect(pending).rejects.toThrow('invalidated');
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    endpoint.invalidate();
    await rejected;
    finish('0x7a69');
    await endpoint.providerForRequest();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('coalesces within each admission class and invalidates both classes together', async () => {
    const started: { requestClass: string; signal: AbortSignal; finish: (value: string) => void }[] = [];
    const send = vi.fn(() => new Promise<string>(finish => {
      const { requestClass, signal } = activeRpcRequestContext();
      started.push({ requestClass, signal: signal!, finish });
    }));
    const endpoint = new ValidatedRpcEndpoint({ send } as never, URL, 31337n);
    const pending = (['foreground', 'background', 'foreground'] as const).map(requestClass =>
      withOwnedRpcRequestContext({ requestClass }, () => endpoint.providerForRequest()));
    const outcomes = Promise.allSettled(pending);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(started.map(({ requestClass }) => requestClass).sort()).toEqual(['background', 'foreground']);

    endpoint.invalidate();
    for (const result of await outcomes) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason.message).toContain('invalidated');
    }
    expect(started.every(({ signal }) => signal.aborted)).toBe(true);
    for (const { finish } of started) finish('0x7a69');
    send.mockResolvedValue('0x7a69');
    await endpoint.providerForRequest();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('does not cache a mismatch and can revalidate a corrected endpoint', async () => {
    const send = vi.fn().mockResolvedValueOnce('0x1').mockResolvedValue('0x7a69');
    const endpoint = new ValidatedRpcEndpoint({ send } as never, URL, 31337n);
    await expect(endpoint.providerForRequest()).rejects.toThrow('does not match RPC chainId 1');
    await endpoint.providerForRequest();
    await endpoint.providerForRequest();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('leaves dynamic network detection with the provider', async () => {
    const provider = { send: vi.fn() };
    expect(await new ValidatedRpcEndpoint(provider as never, URL).providerForRequest()).toBe(provider);
    expect(provider.send).not.toHaveBeenCalled();
  });

  it.each(['read', 'nonce', 'populate', 'broadcast', 'receipt'] as const)(
    'rejects a wrong-chain endpoint before %s I/O without an adapter hook', async (phase) => {
      const operation = vi.fn(async () => ({}));
      const send = vi.fn(async () => '0x1');
      const provider = { send, getTransactionCount: operation, broadcastTransaction: operation, getTransactionReceipt: operation };
      const endpoint = new ValidatedRpcEndpoint(provider as never, URL, 31337n);
      const client = new RpcFailoverClient(() => [endpoint], () => 'evm:31337');
      const contract = { connect: () => ({ write: { populateTransaction: operation } }) };
      const signer = { connect: operation };
      const attempt = phase === 'read' ? client.read('read', operation)
        : phase === 'nonce' ? client.pendingNonce('0xwallet', 'nonce')
          : phase === 'populate' ? client.prepareTransaction(contract as never, 'write', [], signer as never, 'write')
            : phase === 'broadcast' ? client.broadcast('0xsigned', '0xhash', 'write')
              : client.getReceipt('0xhash');
      await expect(attempt).rejects.toThrow('does not match RPC chainId 1');
      expect(send).toHaveBeenCalledExactlyOnceWith('eth_chainId', []);
      expect(operation).not.toHaveBeenCalled();
    },
  );
});

it('charges a late validation waiter until the provider settles even if every waiter leaves', async () => {
  const gate = Promise.withResolvers<string>();
  const send = vi.fn(() => gate.promise);
  const endpoint = new ValidatedRpcEndpoint({ send } as never, URL, 31337n);
  const first = new AbortController(), next = new AbortController();
  const request = (signal: AbortSignal) =>
    withOwnedRpcRequestContext({ signal, requestClass: 'background' }, () => endpoint.providerForRequest());
  const ordinary = request(first.signal);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const pending: Promise<unknown>[] = [];
  const refresh = withPhysicalWork(op => pending.push(op), () => request(next.signal));
  next.abort(new Error('cancel'));
  await expect(refresh).rejects.toThrow('cancel');
  first.abort(new Error('left'));
  await expect(ordinary).rejects.toThrow('left');
  const retired = vi.fn();
  const drain = Promise.allSettled(pending).then(retired);
  await new Promise(resolve => setImmediate(resolve));
  expect(retired).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  gate.resolve('0x7a69');
  await drain;
  expect(retired).toHaveBeenCalledOnce();
});

it('shares validation retirement within a flight and isolates overlapping invalidations', async () => {
  const old = Promise.withResolvers<string>(), next = Promise.withResolvers<string>();
  const send = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const endpoint = new ValidatedRpcEndpoint({ send } as never, URL, 31337n);
  const enroll = () => {
    const tasks: Promise<unknown>[] = [];
    const result = withPhysicalWork(op => tasks.push(op), () => endpoint.providerForRequest());
    return { result, tasks };
  };
  const first = enroll(), second = enroll();
  const invalid = Promise.all([first, second].map(w => expect(w.result).rejects.toThrow('invalidated')));
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(first.tasks).toHaveLength(1);
  expect(second.tasks).toHaveLength(1);
  expect(first.tasks[0]).toBe(second.tasks[0]);
  endpoint.invalidate();
  const fresh = enroll();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(fresh.tasks[0]).not.toBe(first.tasks[0]);
  let retired = false;
  void first.tasks[0]!.then(() => { retired = true; });
  next.resolve('0x7a69');
  await Promise.all([fresh.result, ...fresh.tasks]);
  expect(retired).toBe(false);
  old.resolve('0x7a69');
  await Promise.all([invalid, ...first.tasks]);
  expect(retired).toBe(true);
});
