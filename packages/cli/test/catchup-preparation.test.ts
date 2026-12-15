import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { createInlineCatchupRunner } from '../src/catchup-runner.js';
import { withCatchupPreparation } from '../src/catchup-preparation.js';
import { catchupReadinessResult } from './_helpers/catchup-readiness-fixtures.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('shared catch-up preparation', () => {
  it('prepares metadata before the inline peer walk and keeps authority host-local', async () => {
    const held = gate();
    const prepare = vi.fn(async () => { await held.promise; return 'already-confirmed'; });
    const walk = vi.fn(async () => catchupReadinessResult());
    const agent = { prepareContextGraphCatchupMetadata: prepare, syncContextGraphFromConnectedPeers: walk } as unknown as DKGAgent;
    const runner = createInlineCatchupRunner(agent);
    const admission = { outcome: 'allowed', source: 'system', grantScope: 'public', reason: 'test', metadataBootstrap: 'eligible' } as const;
    const run = runner.run({ contextGraphId: 'cg', includeSharedMemory: true, admissionAuthority: admission });
    expect(prepare).toHaveBeenCalledWith('cg', admission, expect.any(AbortSignal));
    expect(walk).not.toHaveBeenCalled();
    held.release(); await run;
    expect(walk).toHaveBeenCalledOnce();
    expect(walk.mock.calls[0]).not.toContain(admission);
    await runner.close();
  });

  it('owns hash-to-cleartext continuation and retries only the final metadata pull', async () => {
    const steps: string[] = [];
    const authority = { outcome: 'allowed', source: 'system', grantScope: 'public', reason: 'test', metadataBootstrap: 'eligible' } as const;
    const prepare = vi.fn(async (id: string) => { steps.push(`prepare ${id}`); return 'not-found'; });
    const walk = vi.fn(async ({ contextGraphId }: { contextGraphId: string }) => {
      steps.push(`walk ${contextGraphId}`);
      return catchupReadinessResult({ dataSynced: contextGraphId === 'clear' ? 7 : 0 });
    });
    const agent = { prepareContextGraphCatchupMetadata: prepare,
      resolveContextGraphIdAlias: (id: string) => id === 'hash' ? 'clear' : undefined } as unknown as DKGAgent;
    const runner = withCatchupPreparation(agent, { run: walk, close: async () => {} });
    const result = await runner.run({ contextGraphId: 'hash', includeSharedMemory: true,
      admissionAuthority: authority, onContextGraphResolved: id => { steps.push(`resolved ${id}`); } });
    expect(steps).toEqual(['prepare hash', 'walk hash', 'resolved clear', 'prepare clear', 'walk clear', 'prepare clear']);
    expect(result.dataSynced).toBe(7);
    for (const call of prepare.mock.calls) expect(call).toEqual([expect.any(String), authority, expect.any(AbortSignal)]);
    expect(walk.mock.calls).toEqual([
      [{ contextGraphId: 'hash', includeSharedMemory: true }],
      [{ contextGraphId: 'clear', includeSharedMemory: true }],
    ]);
    await runner.close();
  });

  it('does not start alias continuation after closing during the first walk', async () => {
    const held = gate();
    const prepare = vi.fn(async () => 'not-found');
    const walk = vi.fn(async () => { await held.promise; return catchupReadinessResult(); });
    const agent = { prepareContextGraphCatchupMetadata: prepare,
      resolveContextGraphIdAlias: () => 'clear' } as unknown as DKGAgent;
    const resolved = vi.fn();
    const runner = withCatchupPreparation(agent, { run: walk, close: async () => {} });
    const run = runner.run({ contextGraphId: 'hash', includeSharedMemory: false, onContextGraphResolved: resolved });
    const rejected = expect(run).rejects.toThrow('closed');
    await vi.waitFor(() => expect(walk).toHaveBeenCalledOnce());
    await runner.close(); held.release(); await rejected;
    expect(prepare).toHaveBeenCalledOnce();
    expect(walk).toHaveBeenCalledOnce();
    expect(resolved).not.toHaveBeenCalled();
  });

  it('aborts preparation on close and never starts the walk after the preparation settles', async () => {
    const held = gate(); let signal: AbortSignal | undefined;
    const agent = { prepareContextGraphCatchupMetadata: async (_cg: string, _authority: unknown, current: AbortSignal) => {
      signal = current; await held.promise; return 'not-found';
    } } as unknown as DKGAgent;
    const walk = vi.fn(async () => catchupReadinessResult());
    const runner = withCatchupPreparation(agent, { run: walk, close: async () => {} });
    const run = runner.run({ contextGraphId: 'cg', includeSharedMemory: false });
    const rejected = expect(run).rejects.toThrow('closed');
    await runner.close(); expect(signal?.aborted).toBe(true); held.release(); await rejected;
    expect(walk).not.toHaveBeenCalled();
  });
});
