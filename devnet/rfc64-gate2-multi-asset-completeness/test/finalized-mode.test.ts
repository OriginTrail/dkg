import { id } from 'ethers';
import { Gate2AgentChild } from '../agent-child.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildGate2RuntimeManifestV1 } from '../runtime-provenance.ts';
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFinalizedMode, finalizedReady, finalizedEnvironment, type FinalizedMode } from '../finalized-mode.ts';

import { spawnGate2HarnessAgentV1 } from '../two-agent-harness.ts';
import { GATE2_ADAPTER_PROTOCOL_VERSION, GATE2_REAL_DKG_AGENT_ADAPTER_ID, GATE2_AGENT_EVENT_PREFIX } from '../model.js';
import { ChildProcessRegistry } from '../../rfc64-persistence-lifecycle/process-lifecycle.js';

const mode = {
  kind: 'vm',
  accessPolicy: 1,
  assets: [{ assertionRoot: '0x' + '12'.repeat(32), assertionVersion: '1',
    authorAddress: '0x' + '11'.repeat(20), kaId: '1' }],
  contextGraphId: 'scope',
  nameHash: id('scope'),
  onChainContextGraphId: '2',
} as const satisfies FinalizedMode;

test('public and private receiver inputs round trip through canonical validation', () => {
  for (const accessPolicy of [0, 1] as const) {
    const { kind, ...config } = { ...mode, accessPolicy };
    const env = finalizedEnvironment({ kind, ...config });
    assert.deepEqual(parseFinalizedMode(env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG), { kind, ...config });
  }
});

test('rejects ambiguous, malformed and oversized inputs', () => {
  for (const input of [{}, { ...mode, kind: 'off' }, { ...mode, assets: [] },
    { ...mode, accessPolicy: undefined }, { ...mode, kind: 'unknown' },
    { ...mode, nameHash: mode.nameHash.toUpperCase() },
    { ...mode, assets: Array(1025).fill(mode.assets[0]) },
    { ...mode, assets: [{ ...mode.assets[0], authorAddress: '0x' + '00'.repeat(20) }] }]) {
    assert.throws(() => parseFinalizedMode(JSON.stringify(input)));
  }
  const atLimit = JSON.stringify({ kind: 'off' }).padEnd(1_000_000);
  assert.deepEqual(parseFinalizedMode(atLimit), { kind: 'off' });
  assert.throws(() => parseFinalizedMode(atLimit + ' '), /Oversized finalized runtime mode/);
});

test('validates buffered and pending child startup handshakes', async () => {
  const registry = new ChildProcessRegistry();
  try {
    async function ready(finalizedMode: FinalizedMode, change: Record<string, unknown> = {}, buffered = false) {
      const event = {
        event: 'ready', role: 'receiver', runtimeBuildManifestDigest: 'manifest',
        initialChainPoll: finalizedMode.kind === 'vm' ? 'completed' : 'off', processId: 101,
        adapterId: GATE2_REAL_DKG_AGENT_ADAPTER_ID, protocolVersion: GATE2_ADAPTER_PROTOCOL_VERSION,
        agentClass: 'DKGAgent', catalogServiceStarted: true, startupRepair: null, peerId: 'peer',
        multiaddr: '/ip4/127.0.0.1/tcp/1234', processIdentity: { hostIdentity: 'host-a', pid: 101 },
        ...finalizedReady(finalizedMode.kind), ...change,
      };
      const child = new Gate2AgentChild({
        registry, role: 'receiver', runtimeManifestDigest: 'manifest',
        expectedKind: finalizedMode.kind, eventTimeoutMs: 5000,
        spawn: {
          command: process.execPath, cwd: process.cwd(), env: process.env,
          args: ['-e', `console.log(${JSON.stringify(GATE2_AGENT_EVENT_PREFIX + JSON.stringify(event))})`],
        },
      });
      if (buffered) await child.tracked.closed;
      return child.waitForReady();
    }
    for (const buffered of [false, true]) {
      assert.equal((await ready({ kind: 'off' }, {}, buffered)).finalizedRuntimeKind, 'off');
      assert.equal((await ready(mode, {}, buffered)).finalizedRuntimeKind, 'vm');
      for (const [change, error] of [
        [{ finalizedRuntimeKind: undefined }, /Expected finalized runtime vm in adapter ready event/],
        [{ finalizedRuntimeKind: 'off' }, /Expected finalized runtime vm in adapter ready event/],
        [{ finalizedVmRuntime: false }, /Expected finalized runtime vm in adapter ready event/],
        [{ role: 'author' }, /ready role differs from expected/],
        [{ runtimeBuildManifestDigest: 'other' }, /ready runtime manifest differs from expected/],
        [{ catalogServiceStarted: false }, /ready catalog service differs from expected/],
        [{ initialChainPoll: 'off' }, /ready initial poll differs from expected/],
      ] as const) await assert.rejects(ready(mode, change, buffered), error);
      await assert.rejects(ready({ kind: 'off' }, finalizedReady('vm'), buffered),
        /Expected finalized runtime off in adapter ready event/);
    }
  } finally {
    await registry.terminateAllThenCleanup(() => {});
  }
});

test('real adapter reports off despite inherited settings, and VM after loopback startup', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const runtimeManifestDigest = buildGate2RuntimeManifestV1(repoRoot, sourceCommit).manifestDigest;
  const key = 'DKG_RFC64_GATE2_FINALIZED_VM_CONFIG';
  const inherited = process.env[key];
  const registry = new ChildProcessRegistry();
  const dir = await mkdtemp(join(tmpdir(), 'dkg-ready-'));
  try {
    process.env[key] = finalizedEnvironment(mode)[key];
    for (const finalizedMode of [{ kind: 'off' } as const, { ...mode, accessPolicy: 0 as const }]) {
      const child = spawnGate2HarnessAgentV1({
        repoRoot, sourceCommit, runtimeManifestDigest, registry, role: 'receiver',
        dataDir: join(dir, finalizedMode.kind),
        ...(finalizedMode.kind === 'vm' ? { finalizedMode } : { finalizedMode, networkChainId: 'otp:20430' }),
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
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});
