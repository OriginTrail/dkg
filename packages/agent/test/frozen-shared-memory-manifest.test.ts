import { runSyncSingleFlight } from '../src/sync-single-flight.js';
import { describe, expect, it } from 'vitest';
import { FrozenSharedMemoryManifestRun } from '../src/sync/requester/frozen-shared-memory-manifest.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
const scope = { peerId: 'peer', contextGraphId: 'cg', includeRootScope: true, mode: 'ordinary' as const };
const page = (overrides: Partial<SyncPageResult> = {}): SyncPageResult => ({
  quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"', graph: 'urn:g' }],
  quadRawOffsets: [0], bytesReceived: 100, decodedBytesReceived: 200,
  resumedFromOffset: 0, nextOffset: 1, checkpointKey: 'key', completed: true, timedOut: false,
  ...overrides,
} as SyncPageResult);
const pages = () => ({ metadata: page(), data: page() });
const limits = { maxBytes: 4096, maxQuads: 4, maxEntries: 2, ttlMs: 100 };
describe('run-owned frozen SWM manifests', () => {
  it('owns defensive copies, charges no repeated wire bytes, and isolates runs and scopes', () => {
    const run = new FrozenSharedMemoryManifestRun(); const source = pages();
    run.remember(scope, source, true);
    source.metadata.quads[0].object = '"changed"'; source.metadata.quadRawOffsets![0] = 9;
    const retained = run.read(scope)!;
    expect(retained.metadata.quads[0].object).toBe('"value"');
    expect(retained.metadata.quadRawOffsets).toEqual([0]);
    expect(retained.metadata.bytesReceived).toBe(0); expect(retained.metadata.decodedBytesReceived).toBe(0);
    retained.metadata.quads[0].subject = 'urn:mutated';
    expect(run.read(scope)!.metadata.quads[0].subject).toBe('urn:s');
    expect(new FrozenSharedMemoryManifestRun().read(scope)).toBeUndefined();
    for (const change of [{ peerId: 'other' }, { contextGraphId: 'other' }, { includeRootScope: false }, { mode: 'selected-recovery' as const }]) {
      expect(run.read({ ...scope, ...change })).toBeUndefined();
    }
    run.close(); run.remember(scope, pages(), true); expect(run.read(scope)).toBeUndefined();
  });
  it('refuses incomplete prefixes and completed resumed suffixes', () => {
    for (const candidate of [
      { metadata: page({ resumedFromOffset: 4 }), data: page(), whole: false },
      { metadata: page({ completed: false, timedOut: true }), data: page(), whole: true },
      { metadata: page(), data: page({ resumedFromOffset: 4 }), whole: true },
      { metadata: page(), data: page({ completed: false, timedOut: true }), whole: true },
    ]) {
      const run = new FrozenSharedMemoryManifestRun();
      run.remember(scope, candidate, candidate.whole); expect(run.read(scope)).toBeUndefined();
    }
    // A selected owner may have retained the prefix across several fetches.
    const run = new FrozenSharedMemoryManifestRun();
    run.remember(scope, { metadata: page({ resumedFromOffset: 1 }), data: page() }, true);
    expect(run.read(scope)).toBeDefined();
  });
  it('expires, forgets on fresh reads, and invalidates on authority replacement or revocation', () => {
    let now = 0; const run = new FrozenSharedMemoryManifestRun(limits, () => now);
    const authority = new AbortController(); const guarded = { ...scope, authoritySignal: authority.signal };
    run.remember(guarded, pages(), true); authority.abort(); expect(run.read(guarded)).toBeUndefined();
    run.remember(guarded, pages(), true); expect(run.read(guarded)).toBeUndefined();
    run.remember(scope, pages(), true); expect(run.read({ ...scope, authoritySignal: new AbortController().signal })).toBeUndefined();
    run.remember(scope, pages(), true); now = 100; expect(run.read(scope)).toBeUndefined();
    run.remember(scope, pages(), true); run.forget(scope); expect(run.read(scope)).toBeUndefined();
  });
  it('bounds entries, bytes, and rows before retaining a manifest', () => {
    const run = new FrozenSharedMemoryManifestRun(limits);
    run.remember(scope, pages(), true);
    run.remember({ ...scope, peerId: '2' }, pages(), true);
    run.remember({ ...scope, peerId: '3' }, pages(), true);
    expect(run.read(scope)).toBeUndefined(); expect(run.read({ ...scope, peerId: '3' })).toBeDefined();
    for (const constrained of [{ ...limits, maxBytes: 1 }, { ...limits, maxQuads: 1 }, { ...limits, maxEntries: 0 }]) {
      const bounded = new FrozenSharedMemoryManifestRun(constrained);
      bounded.remember(scope, pages(), true); expect(bounded.read(scope)).toBeUndefined();
    }
  });
});

describe('fresh single-flight ownership behind frozen replay', () => {
  it('executes every queued fresh request rather than joining a different manifest run', async () => {
    const agent = {}; const run = new FrozenSharedMemoryManifestRun();
    run.remember(scope, pages(), true);
    let releaseTransfer!: () => void; let releaseReplay!: () => void; let replayStarted!: () => void;
    const transfer = new Promise<void>(resolve => { releaseTransfer = resolve; });
    const replay = new Promise<void>(resolve => { releaseReplay = resolve; });
    const started = new Promise<void>(resolve => { replayStarted = resolve; });
    const meta = { scope: 'shared-memory' as const, fresh: true };
    const first = runSyncSingleFlight(agent, 'same-peer-cg', async () => { await transfer; return 'initial'; }, meta);
    const continuation = runSyncSingleFlight(agent, 'same-peer-cg', async () => {
      replayStarted(); await replay; return run.read(scope)!.metadata.quads[0].object;
    }, meta);
    let fetches = 0;
    const fresh = runSyncSingleFlight(agent, 'same-peer-cg', async () => {
      run.forget(scope); fetches++; return 'newly-published-payload';
    }, meta);
    releaseTransfer(); await first; await started;
    expect(fetches).toBe(0);
    releaseReplay();
    expect(await continuation).toBe('"value"');
    expect(await fresh).toBe('newly-published-payload');
    expect(fetches).toBe(1);
    run.close();
  });
});
