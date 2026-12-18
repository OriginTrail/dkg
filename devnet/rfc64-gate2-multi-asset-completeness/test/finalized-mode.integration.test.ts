import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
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
      { kind: 'off' }, { kind: 'off', networkChainId: 'otp:20430' }, { ...mode, accessPolicy: 0 }, mode,
    ] as const).entries()) {
      const child = spawnGate2HarnessAgentV1({
        repoRoot, sourceCommit, runtimeManifestDigest, registry, role: 'receiver',
        dataDir: join(dir, String(i)), finalizedMode,
      });
      const event = await child.waitForReady();
      assert.equal(event.finalizedRuntimeKind, finalizedMode.kind);
      assert.equal(event.activeChainId, i === 0 ? null : 'otp:20430');
      assert.equal(event.finalizedVmRuntime, finalizedMode.kind === 'vm');
      assert.equal(event.initialChainPoll, finalizedMode.kind === 'vm' ? 'completed' : 'off');
      const write = mock.method(child.child.stdin, 'write');
      await assert.rejects(child.request('stop', 'invalid', 'ready'), /Use waitForReady/);
      assert.equal(write.mock.callCount(), 0);
      write.mock.restore();
      const result = await child.request('contextGraphOnChainIdReadback', 'read-' + finalizedMode.kind,
        'operation-completed', { contextGraphId: mode.contextGraphId });
      // A private graph has no open-policy local name binding before admission.
      assert.equal(result.output, finalizedMode.kind === 'vm' && finalizedMode.accessPolicy === 0
        ? mode.onChainContextGraphId : null, JSON.stringify(finalizedMode));
      await child.stop('stop-' + finalizedMode.kind);
    }
    // The adapter still has its graph for direct lookups. Only the chain
    // head read fails, so a lookup or subscription cannot certify the scan.
    const failed = spawn(process.execPath, [
      '--import', 'tsx', '--import', resolve(import.meta.dirname, '../runtime-load-hook.ts'),
      '--import', resolve(import.meta.dirname, 'failed-head.ts'),
      resolve(repoRoot, 'packages/cli/dist/cli.js'), 'rfc64-gate2-adapter', 'receiver',
    ], {
      cwd: repoRoot,
      env: {
        ...finalizedEnvironment(mode),
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        DKG_RFC64_GATE2_ADAPTER_DATA_DIR: join(dir, 'failed-head'),
        DKG_RFC64_GATE2_AGENT_MASTER_KEY_HEX: '2b'.repeat(32),
        DKG_RFC64_GATE2_RUNTIME_MANIFEST_DIGEST: runtimeManifestDigest,
        DKG_RFC64_GATE2_RUNTIME_SOURCE_COMMIT: sourceCommit,
        DKG_RFC64_RUNTIME_HOST_IDENTITY: 'failed-head-host',
      },
      timeout: 45_000,
    });
    const tracked = registry.track(failed);
    let stdout = '';
    let stderr = '';
    failed.stdout.on('data', chunk => { stdout += chunk; });
    failed.stderr.on('data', chunk => { stderr += chunk; });
    await tracked.closed;
    assert.match(stdout, /"event":"boot-failed".*Initial chain poll did not discover/, stderr);
    assert.doesNotMatch(stdout, /"event":"ready"/);
  } finally {
    if (inheritedNetwork === undefined) delete process.env[networkKey];
    else process.env[networkKey] = inheritedNetwork;
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});
