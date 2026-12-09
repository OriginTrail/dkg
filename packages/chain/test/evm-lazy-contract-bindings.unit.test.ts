import { afterEach, describe, expect, it, vi } from 'vitest';
import { Contract } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { withRpcRequestContext } from '../src/rpc-request-transport.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const retired = new Contract('0x0000000000000000000000000000000000000002', []);
const current = new Contract('0x0000000000000000000000000000000000000003', []);
const cases = [
  { key: 'identityStorage', name: 'IdentityStorage', method: 'getIdentityStorage', optional: false },
  { key: 'stakingStorage', name: 'StakingStorage', method: 'getStakingStorage', optional: true },
  { key: 'convictionStakingStorage', name: 'ConvictionStakingStorage', method: 'getConvictionStakingStorage', optional: true },
  { key: 'chronos', name: 'Chronos', method: 'getCurrentEpoch', optional: false },
] as const;
const adapters: EVMChainAdapter[] = [];
afterEach(() => { for (const adapter of adapters.splice(0)) adapter.destroy(); vi.restoreAllMocks(); });
function fixture() {
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', privateKey: PRIVATE_KEY,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337', allowNoAdminSigner: true,
  });
  adapters.push(adapter);
  // Hold the physical Hub lookup; preserve the real lazy getters and invalidators.
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const resolve = vi.spyOn(adapter, 'resolveContract')
    .mockImplementationOnce(async () => { await held; return retired; })
    .mockResolvedValue(current);
  const read = vi.spyOn(adapter, 'readContract').mockResolvedValue(17n);
  return { adapter, resolve, read, release };
}

describe('lazy binding writes cannot cross their owner lifetime', () => {
  it.each(cases)('does not overwrite a replacement $name after rotation', async ({ key, name, method, optional }) => {
    const f = fixture();
    const pending = f.adapter[method]().then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    f.adapter.applyHubRotationEventName(name);
    f.adapter.contracts[key] = current;
    f.release();
    const result = await pending;
    expect(result).toMatchObject(optional ? { value: null } : { error: expect.any(Error) });
    expect(f.adapter.contracts[key]).toBe(current);
    expect(f.read).not.toHaveBeenCalled();
    const next = await f.adapter[method]();
    expect(next).toBe(key === 'chronos' ? 17n : current);
    expect(f.resolve).toHaveBeenCalledTimes(1);
  });

  it.each(cases)('leaves $name unbound after a bulk reset, and permits a fresh lookup', async ({ key, method, optional }) => {
    const f = fixture();
    const pending = f.adapter[method]().then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    f.adapter.invalidateAllBoundContracts();
    f.release();
    expect(await pending).toMatchObject(optional ? { value: null } : { error: expect.any(Error) });
    expect(f.adapter.contracts[key]).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
    await f.adapter[method]();
    expect(f.adapter.contracts[key]).toBe(current);
    expect(f.resolve).toHaveBeenCalledTimes(2);
  });

  it.each(cases)('cannot bind $name after destroy', async ({ key, method, optional }) => {
    const f = fixture();
    const pending = f.adapter[method]().then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    f.adapter.destroy();
    f.release();
    expect(await pending).toMatchObject(optional ? { value: null } : { error: expect.any(Error) });
    expect(f.adapter.contracts[key]).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
    await f.adapter[method]().catch(() => undefined);
    expect(f.resolve).toHaveBeenCalledTimes(1);
  });

  it.each(cases)('cannot bind $name for a cancelled caller', async ({ key, method, optional }) => {
    const f = fixture();
    const controller = new AbortController();
    const pending = withRpcRequestContext({ signal: controller.signal }, () => f.adapter[method]())
      .then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    controller.abort(new Error('caller ended'));
    f.release();
    expect(await pending).toMatchObject(optional ? { value: null } : { error: expect.any(Error) });
    expect(f.adapter.contracts[key]).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
  });

  it('does not restore Chronos through the Random Sampling block-context path', async () => {
    const f = fixture();
    f.adapter.init = async () => undefined;
    f.adapter.contracts.randomSampling = current;
    f.adapter.contracts.randomSamplingStorage = current;
    const reader = f.adapter.getRandomSamplingReadContextReader();
    const pending = reader.readRandomSamplingBlockContext();
    // The capability first awaits init, then enters the held lazy lookup.
    await vi.waitFor(() => expect(f.resolve).toHaveBeenCalledWith('Chronos'));
    f.adapter.applyHubRotationEventName('Chronos');
    f.adapter.contracts.chronos = current;
    f.release();
    await expect(pending).resolves.toBeUndefined();
    expect(f.adapter.contracts.chronos).toBe(current);
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(cases)('refuses a cached $name after destruction without another Hub lookup', async ({ key, method, optional }) => {
    const f = fixture();
    f.adapter.contracts[key] = current;
    f.adapter.destroy();
    const result = await f.adapter[method]().then((value: unknown) => ({ value }), (error: unknown) => ({ error }));
    expect(result).toMatchObject(optional ? { value: null } : { error: expect.any(Error) });
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    f.release();
  });

  it('fences a direct IdentityStorage refresh invalidation as well as a Hub rotation', async () => {
    const f = fixture();
    const pending = f.adapter.getIdentityStorage({ refresh: true }).catch((error: unknown) => error);
    f.adapter.invalidateIdentityStorageBinding();
    f.release();
    expect(await pending).toBeInstanceOf(Error);
    expect(f.adapter.contracts.identityStorage).toBeUndefined();
    await expect(f.adapter.getIdentityStorage()).resolves.toBe(current);
  });
});
