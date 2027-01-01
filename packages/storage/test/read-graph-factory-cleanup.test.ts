import { describe, expect, it, vi } from 'vitest';
import { createTripleStore, registerTripleStoreAdapter, type TripleStore } from '../src/triple-store.js';
import { ReadGraphsUnsupportedError } from '../src/read-graph/read-graphs-unsupported.js';
import { OxigraphStore } from '../src/adapters/oxigraph.js';

let backendId = 0;
function register(adapter: TripleStore) {
  const backend = `read-graph-cleanup-${++backendId}`;
  registerTripleStoreAdapter(backend, async () => adapter);
  return { backend, readGraphs: { modes: { default: 'build' as const } } };
}

describe('factory ownership of refused adapters', () => {
  it.each([false, true])('waits for close before reporting the original capability refusal (close rejects: %s)', async failClose => {
    let entered!: () => void, release!: () => void;
    const closing = new Promise<void>(done => { entered = done; });
    const held = new Promise<void>(done => { release = done; });
    const close = vi.fn(async () => { entered(); await held; if (failClose) throw new Error('cleanup failed'); });
    const adapter = { delete: async () => undefined, close } as unknown as TripleStore;
    let settled = false;
    const outcome = createTripleStore(register(adapter)).then(
      () => { settled = true; return undefined; },
      error => { settled = true; return error; },
    );
    try {
      await closing;
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally { release(); }
    const error = await outcome;
    expect(error).toBeInstanceOf(ReadGraphsUnsupportedError);
    expect(error).toMatchObject({ code: 'READ_GRAPHS_UNSUPPORTED', missingMethods: ['delete'] });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('preserves the capability refusal when cleanup throws synchronously', async () => {
    const close = vi.fn(() => { throw new Error('synchronous close failure'); });
    await expect(createTripleStore(register({ delete: async () => undefined, close } as unknown as TripleStore)))
      .rejects.toBeInstanceOf(ReadGraphsUnsupportedError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('drains the wrapped adapter when later literal storage configuration fails', async () => {
    const adapter = new OxigraphStore();
    const original = adapter.close.bind(adapter);
    const close = vi.spyOn(adapter, 'close').mockImplementation(async () => {
      await original();
      throw new Error('secondary cleanup failure');
    });
    await expect(createTripleStore({
      ...register(adapter),
      readGraphs: { modes: { default: 'off' } },
      largeLiteralStorage: { enabled: true },
    })).rejects.toThrow('largeLiteralStorage.directory is required');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('leaves a successfully constructed adapter open until its caller closes the store', async () => {
    const adapter = new OxigraphStore();
    const close = vi.spyOn(adapter, 'close');
    const config = register(adapter);
    const store = await createTripleStore({ ...config, readGraphs: { modes: { default: 'off' } } });
    expect(close).not.toHaveBeenCalled();
    await store.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
