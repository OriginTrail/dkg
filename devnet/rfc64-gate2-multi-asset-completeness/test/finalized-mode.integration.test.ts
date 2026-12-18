import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildGate2RuntimeManifestV1 } from '../runtime-provenance.ts';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { finalizedEnvironment } from '../finalized-mode.ts';
import { spawnGate2HarnessAgentV1 } from '../two-agent-harness.ts';
import { ChildProcessRegistry } from '../../rfc64-persistence-lifecycle/process-lifecycle.js';
import { mode } from './finalized-fixture.ts';

test('real adapter reports off despite inherited settings, and VM after loopback startup', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const runtimeManifestDigest = buildGate2RuntimeManifestV1(repoRoot, sourceCommit).manifestDigest;
  const key = 'DKG_RFC64_GATE2_FINALIZED_VM_CONFIG';
  const inherited = process.env[key];
  const networkKey = 'DKG_RFC64_GATE2_NETWORK_CHAIN_ID';
  const inheritedNetwork = process.env[networkKey];
  const registry = new ChildProcessRegistry();
  const dir = await mkdtemp(join(tmpdir(), 'dkg-ready-'));
  try {
    process.env[key] = finalizedEnvironment(mode)[key];
    process.env[networkKey] = 'invalid inherited network';
    for (const [i, finalizedMode] of ([
      { kind: 'off' }, { kind: 'off', networkChainId: 'otp:20430' }, { ...mode, accessPolicy: 0 },
    ] as const).entries()) {
      const child = spawnGate2HarnessAgentV1({
        repoRoot, sourceCommit, runtimeManifestDigest, registry, role: 'receiver',
        dataDir: join(dir, String(i)), finalizedMode,
      });
      const event = await child.waitForReady();
      assert.equal(event.finalizedRuntimeKind, finalizedMode.kind);
      assert.equal(event.finalizedVmRuntime, finalizedMode.kind === 'vm');
      assert.equal(event.initialChainPoll, finalizedMode.kind === 'vm' ? 'completed' : 'off');
      const write = mock.method(child.child.stdin, 'write');
      await assert.rejects(child.request('stop', 'invalid', 'ready'), /Use waitForReady/);
      assert.equal(write.mock.callCount(), 0);
      write.mock.restore();
      const result = await child.request('contextGraphOnChainIdReadback', 'read-' + finalizedMode.kind,
        'operation-completed', { contextGraphId: mode.contextGraphId });
      assert.equal(result.output, finalizedMode.kind === 'vm' ? mode.onChainContextGraphId : null);
      await child.stop('stop-' + finalizedMode.kind);
    }
  } finally {
    if (inheritedNetwork === undefined) delete process.env[networkKey];
    else process.env[networkKey] = inheritedNetwork;
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});
