import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { buildGate2RuntimeManifestV1 } from '../runtime-provenance.ts';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { finalizedEnvironment } from '../finalized-mode.ts';
import { Gate2AgentChild } from '../agent-child.ts';
import { gate2Launch, spawnGate2HarnessAgentV1 } from '../two-agent-harness.ts';
import { ChildProcessRegistry } from '../../rfc64-persistence-lifecycle/process-lifecycle.js';
import { runSingleVm } from '../single-asset-vm.ts';
import { mode } from './finalized-fixture.ts';

test('real adapter reports off despite inherited settings, and VM after loopback startup', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const runtimeManifestDigest = buildGate2RuntimeManifestV1(repoRoot, sourceCommit).manifestDigest;
  const key = 'DKG_RFC64_GATE2_FINALIZED_VM_CONFIG';
  const inherited = process.env[key];
  const networkKey = 'DKG_RFC64_GATE2_NETWORK_CHAIN_ID';
  const inheritedNetwork = process.env[networkKey];
  const inheritedScan = process.env.GATE2_TEST_SCAN;
  function launchFixture(label: string, fault?: string, legacy?: object | 'none') {
    const finalizedMode = fault === 'missing-policy' ? { ...mode, accessPolicy: 0 as const } : mode;
    const { preload, command, cwd, env: defaults } = gate2Launch({
      repoRoot, sourceCommit, runtimeManifestDigest, registry, role: 'receiver',
      dataDir: join(dir, label), finalizedMode,
    });
    const env: NodeJS.ProcessEnv = { ...defaults };
    if (fault) {
      preload.push('--import', resolve(import.meta.dirname, 'failed-head.ts'));
      Object.assign(env, { GATE2_TEST_SCAN: fault });
    }
    if (legacy === 'none') {
      delete env[key];
      env[networkKey] = 'none';
    } else if (legacy) Object.assign(env, { [key]: JSON.stringify(legacy), [networkKey]: 'otp:20430' });
    const child = spawn(process.execPath, [...preload, ...command], { cwd, env, timeout: 45_000, killSignal: 'SIGKILL' });
    return new Gate2AgentChild({ child, runtimeManifestDigest, expectedKind: legacy === 'none' ? 'off' : 'vm',
      expectedChainId: legacy === 'none' ? null : 'otp:20430',
      eventTimeoutMs: 40_000, registry, role: 'receiver' });
  }
  const registry = new ChildProcessRegistry();
  const dir = await mkdtemp(join(tmpdir(), 'dkg-ready-'));
  try {
    process.env.GATE2_TEST_SCAN = 'head';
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
    const chainless = launchFixture('legacy-none', undefined, 'none');
    assert.equal((await chainless.waitForReady()).activeChainId, null);
    await chainless.stop('stop-chainless');
    const { nameHash } = JSON.parse(finalizedEnvironment(mode)[key]);
    const base = { contextGraphId: mode.contextGraphId, onChainContextGraphId: mode.onChainContextGraphId, nameHash };
    for (const [index, legacy] of [
      { ...base, ...mode.assets[0] },
      { ...base, accessPolicy: 1, assets: [mode.assets[0], { ...mode.assets[0], kaId: '2' }] },
    ].entries()) {
      const receiver = launchFixture('legacy-' + index, undefined, legacy);
      assert.equal((await receiver.waitForReady()).initialChainPoll, 'completed');
      const result = await receiver.request('contextGraphOnChainIdReadback', 'legacy-read-' + index,
        'operation-completed', { contextGraphId: mode.contextGraphId });
      assert.equal(result.output, index === 0 ? mode.onChainContextGraphId : null);
      await receiver.stop('legacy-stop-' + index);
    }
    const duplicate = launchFixture('duplicate', 'duplicate');
    assert.equal((await duplicate.waitForReady()).initialChainPoll, 'completed');
    await duplicate.stop('stop-duplicate');
    for (const fault of ['head', 'tail', 'id', 'hash', 'policy', 'missing-policy', 'replaced'] as const) {
      const failed = launchFixture(fault, fault);
      await assert.rejects(failed.waitForReady(), fault === 'head' || fault === 'tail'
        ? /boot-failed.*discovery scan failed/
        : /boot-failed.*Initial chain poll did not discover/);
      assert.deepEqual(await failed.tracked.closed, { code: 1, signal: null }, failed.diagnosticTail());
      assert.equal(failed.sawEvent('boot-failed'), true, failed.diagnosticTail());
      assert.equal(failed.sawEvent('ready'), false, failed.diagnosticTail());
    }
  } finally {
    if (inheritedScan === undefined) delete process.env.GATE2_TEST_SCAN;
    else process.env.GATE2_TEST_SCAN = inheritedScan;
    if (inheritedNetwork === undefined) delete process.env[networkKey];
    else process.env[networkKey] = inheritedNetwork;
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});

test('the release CLI materializes one private finalized VM asset and applies the signed successor head', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const manifest = buildGate2RuntimeManifestV1(repoRoot, source);
  const registry = new ChildProcessRegistry(20_000);
  const dir = await mkdtemp(join(tmpdir(), 'dkg-apply-'));
  try {
    const result = await runSingleVm(registry, {
      author: join(dir, 'author'), receiver: join(dir, 'receiver'),
    }, source, manifest, 'private');
    assert.equal(result.vm.tripleCount, 2);
    assert.equal(result.applied.inventoryRowCount, '1');
    assert.equal(result.applied.currentCatalogHeadDigest, result.successorDigest);
  } finally {
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});
