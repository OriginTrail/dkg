import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSharedMemoryCatchupSession } from '../src/shared-memory-catchup-session.js';
import { emptySharedMemorySyncResult } from '../src/sync/shared-memory-diagnostics.js';
import type { SharedMemorySyncExecution, SelectedSharedMemorySyncResult } from '../src/sync/shared-memory-freshness.js';

type Port = Parameters<typeof createSharedMemoryCatchupSession>[0];
const admission = { priority: 2, source: 'catchup-foreground' as const };
const ordinary: SharedMemorySyncExecution = { kind: 'ordinary-shared-memory', shared: emptySharedMemorySyncResult() };
const selected: SelectedSharedMemorySyncResult = { kind: 'selected-shared-memory', shared: emptySharedMemorySyncResult(),
  scopeComplete: true, selectedScopeComplete: true,
  requestedScope: { kind: 'selected-public', targets: [{ contextGraphId: 'cg', lane: 'selected-public' }] },
  targetDiagnostics: { selectedPublic: { completed: 1, total: 1 }, ordinaryPrivate: { completed: 0, total: 0 } } };
function fixture(active = true, legacy = false) {
  const state = { active, legacy };
  const execute = vi.fn<Port['syncSharedMemoryFromPeerDetailedExecution']>(
    async (_peer, _graphs, options) => options?.selectedSwmPriority ? selected : ordinary,
  );
  const agent: Port = {
    resolveRfc64SwmRecoveryRuntimeAuthorityV1() { expect(this).toBe(agent); return { lane: 'selected-public', active: state.active }; },
    async canUseLegacySharedMemorySyncForContextGraphV1() { expect(this).toBe(agent); return state.legacy; },
    syncSharedMemoryFromPeerDetailedExecution: execute,
  };
  const session = createSharedMemoryCatchupSession(agent);
  return { state, execute, agent, session, run: (selectedLane = true) => session.run('peer', 'cg', admission, selectedLane) };
}
afterEach(() => vi.useRealTimers());
describe('shared-memory catch-up session ownership', () => {
  it('passes admission to the requested ordinary or explicit selected scope', async () => {
    const f = fixture();
    expect(await f.run(false)).toBe(ordinary);
    expect(f.execute).toHaveBeenLastCalledWith('peer', ['cg'], expect.objectContaining(admission));
    expect(await f.run()).toBe(selected);
    expect(f.execute).toHaveBeenLastCalledWith('peer', ['cg'], expect.objectContaining({ ...admission, selectedSwmPriority: true,
      requestedScope: selected.kind === 'selected-shared-memory' ? selected.requestedScope : undefined }));
    f.session.close(); f.session.begin('cg');
    expect(await f.run()).toMatchObject({ kind: 'catchup-plane-not-attempted' });
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.execute.mock.contexts).toEqual([f.agent, f.agent]);
    expect(f.execute.mock.calls[1][2]?.manifestRun).toBe(f.execute.mock.calls[0][2]?.manifestRun);
  });
  it('shares nonempty selected coverage only while overlapping sessions own the graph', async () => {
    const f = fixture();
    const other = createSharedMemoryCatchupSession(f.agent);
    f.session.begin('cg'); other.begin('cg');
    f.execute.mockResolvedValueOnce({ ...selected, shared: { ...selected.shared, swmCoverage: {
      contextGraphId: 'cg', peerIdSuffix: 'abc', snapshotsResolved: 1, snapshotsTotal: 1,
      manifestComplete: true, missingCount: 0, missingSample: [], materializationFailures: 0,
    } } });
    await f.run();
    f.session.close();
    await other.run('peer2', 'cg', admission, true);
    const options = f.execute.mock.calls[1][2];
    if (!options?.selectedSwmPriority) throw new Error('expected selected options');
    expect(options.coveredElsewhere?.('cg')).toBe(true);
    expect(options.coveredElsewhere?.('other')).toBe(false);
    other.close();
    expect(options.coveredElsewhere?.('cg')).toBe(false);
    const next = createSharedMemoryCatchupSession(f.agent);
    next.begin('cg');
    await next.run('peer3', 'cg', admission, true);
    const fresh = f.execute.mock.calls[2][2];
    if (!fresh?.selectedSwmPriority) throw new Error('expected selected options');
    expect(fresh.coveredElsewhere?.('cg')).toBe(false);
    next.close();
  });
  it('falls back only when the inactive selected lane admits ordinary recovery', async () => {
    const f = fixture(false, true);
    expect(await f.run()).toEqual(ordinary); f.session.close();
  });
  it.each([false, true])('waits for activation within its lifetime (close=%s)', async close => {
    vi.useFakeTimers(); const f = fixture(false); f.session.begin('cg');
    const pending = f.run(); await vi.advanceTimersByTimeAsync(100);
    expect(f.execute).not.toHaveBeenCalled();
    if (close) f.session.close(); else f.state.active = true;
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toMatchObject(close ? { kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true } : { kind: 'selected-shared-memory' });
    expect(f.execute).toHaveBeenCalledTimes(close ? 0 : 1); f.session.close();
  });
  it('expires an inactive lane without dispatching, then allows an independent session', async () => {
    vi.useFakeTimers(); const f = fixture(false); f.session.begin('cg');
    const pending = f.run(); await vi.advanceTimersByTimeAsync(10_001);
    expect(await pending).toMatchObject({ kind: 'catchup-plane-not-attempted', selectedLaneFoundInactive: true });
    f.session.close(); f.state.active = true;
    const next = createSharedMemoryCatchupSession(f.agent);
    expect(await next.run('peer', 'cg', admission, true)).toBe(selected); next.close();
  });
  it.each(['fallback', 'refuse', 'still-selected', 'close'] as const)('rechecks authority after revocation: %s', async transition => {
    const f = fixture();
    f.execute.mockImplementationOnce(async () => {
      f.state.active = transition === 'still-selected'; f.state.legacy = transition !== 'refuse';
      if (transition === 'close') f.session.close();
      throw Object.assign(new Error('revoked'), { code: 'RFC64_SWM_RECOVERY_TARGET_REVOKED' });
    });
    expect(await f.run()).toMatchObject({ kind: transition === 'fallback' ? 'ordinary-shared-memory' : 'catchup-plane-not-attempted' });
    expect(f.execute).toHaveBeenCalledTimes(transition === 'fallback' ? 2 : 1);
    if (transition === 'fallback') expect(f.execute.mock.calls[1][2]?.selectedSwmPriority).not.toBe(true);
    f.session.close();
  });
  it.each([new Error('transport failed'), 'thrown-string', null])('propagates unrelated failures: %s', async error => {
    const f = fixture(); f.execute.mockRejectedValueOnce(error);
    await expect(f.run()).rejects.toBe(error); f.session.close();
  });
  it('rejects an ordinary result from selected execution', async () => {
    const f = fixture();
    f.execute.mockResolvedValueOnce(ordinary);
    await expect(f.run()).rejects.toThrow('Selected shared-memory execution returned an ordinary result'); f.session.close();
  });
  it('does not dispatch after close while ordinary admission is awaiting', async () => {
    const f = fixture(false, true); let release!: (value: boolean) => void;
    f.agent.canUseLegacySharedMemorySyncForContextGraphV1 = () => new Promise(resolve => { release = resolve; });
    const session = createSharedMemoryCatchupSession(f.agent);
    const pending = session.run('peer', 'cg', admission, true);
    session.close(); release(true);
    expect(await pending).toMatchObject({ kind: 'catchup-plane-not-attempted' });
    expect(f.execute).not.toHaveBeenCalled(); f.session.close();
  });
});
