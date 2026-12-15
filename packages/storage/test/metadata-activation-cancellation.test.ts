import { once } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, it, expect, vi } from 'vitest';
import { ChangelogStore, OxigraphStore, OxigraphWorkerStore } from '../src/index.js';

const graph = 'urn:test:metadata';
const root = { graph, subject: 'urn:test:root', predicate: 'urn:test:policy', object: '"current"' };
const update = `CLEAR GRAPH <${graph}>`;

function activate(store: ChangelogStore | OxigraphStore | OxigraphWorkerStore, path: string, signal: AbortSignal) {
  return path === 'root'
    ? store.replaceSubject(graph, root.subject, [], { signal })
    : store.update(update, { signal, touchedGraphs: [graph] });
}

describe.each(['root', 'staged'])('%s metadata activation', path => {
  it('leaves the previous projection intact when retired in the changelog queue', async () => {
    const inner = new OxigraphStore();
    const store = new ChangelogStore(inner);
    const controller = new AbortController();
    const insert = inner.insert.bind(inner);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(inner, 'insert').mockImplementationOnce(async (...args) => {
      await gate;
      return insert(...args);
    });
    try {
      const preceding = store.insert([root]);
      const queued = activate(store, path, controller.signal);
      controller.abort(new Error('metadata ownership retired'));
      release();
      await preceding;
      await expect(queued).rejects.toBe(controller.signal.reason);
      expect(await inner.countQuads(graph)).toBe(1);
      await activate(store, path, new AbortController().signal);
      expect(await inner.countQuads(graph)).toBe(0);
    } finally { release(); await store.close(); }
  });

  it('honors retirement at the embedded store dispatch boundary', async () => {
    const store = new OxigraphStore();
    try {
      await store.insert([root]);
      const controller = new AbortController();
      controller.abort(new Error('metadata ownership retired'));
      await expect(activate(store, path, controller.signal)).rejects.toBe(controller.signal.reason);
      expect(await store.countQuads(graph)).toBe(1);
    } finally { await store.close(); }
  });

  it('honors retirement while waiting for a worker but waits for posted writes to settle', async () => {
    const store = new OxigraphWorkerStore();
    const state = store as unknown as { respawnPromise: Promise<void> | null; worker: Worker };
    let resume!: () => void;
    try {
      await store.insert([root]);
      const controller = new AbortController();
      state.respawnPromise = new Promise<void>(resolve => { resume = resolve; });
      const waiting = activate(store, path, controller.signal);
      controller.abort(new Error('metadata ownership retired'));
      state.respawnPromise = null;
      resume();
      await expect(waiting).rejects.toThrow('metadata ownership retired');
      expect(await store.countQuads(graph)).toBe(1);
      // Hold the real response before it reaches the adapter. A queued read
      // alone cannot distinguish a premature resolution from physical completion.
      const { worker } = state;
      expect(worker.listenerCount('message')).toBe(1);
      const [receive] = worker.listeners('message') as [(response: unknown) => void];
      const response = once(worker, 'message');
      worker.off('message', receive);
      const live = new AbortController();
      const posted = activate(store, path, live.signal);
      const settled = vi.fn();
      void posted.then(settled, settled);
      let reply: unknown;
      try {
        [reply] = await response;
        live.abort();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        expect(store.getWriteRevision(graph).stable).toBe(false);
      } finally {
        worker.on('message', receive);
        if (reply !== undefined) receive(reply);
      }
      await expect(posted).resolves.toBeUndefined();
      expect(settled).toHaveBeenCalledOnce();
      expect(store.getWriteRevision(graph).stable).toBe(true);
      expect(await store.countQuads(graph)).toBe(0);
    } finally { state.respawnPromise = null; resume?.(); await store.close(); }
  });
});
