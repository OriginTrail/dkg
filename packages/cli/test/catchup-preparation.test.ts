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
