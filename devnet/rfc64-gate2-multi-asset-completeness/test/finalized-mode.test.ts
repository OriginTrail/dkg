import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildGate2RuntimeManifestV1 } from '../runtime-provenance.ts';
import { test } from 'node:test';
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
  nameHash: '0x' + 'aa'.repeat(32),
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
    { ...mode, accessPolicy: undefined }, { ...mode, kind: 'unknown' }]) {
    assert.throws(() => parseFinalizedMode(JSON.stringify(input)));
  }
  const atLimit = JSON.stringify({ kind: 'off' }).padEnd(1_000_000);
  assert.deepEqual(parseFinalizedMode(atLimit), { kind: 'off' });
  assert.throws(() => parseFinalizedMode(atLimit + ' '), /Oversized finalized runtime mode/);
});

test('launch overrides inherited VM settings and validates the actual child ready event', async () => {
  const key = 'DKG_RFC64_GATE2_FINALIZED_VM_CONFIG';
  const inherited = process.env[key];
  process.env[key] = finalizedEnvironment(mode)[key];
  const registry = new ChildProcessRegistry();
  try {
    async function ready(finalizedMode: FinalizedMode, change: Record<string, unknown> = {}, buffered = false) {
      const event = {
        event: 'ready', role: 'receiver', runtimeBuildManifestDigest: 'manifest',
        adapterId: GATE2_REAL_DKG_AGENT_ADAPTER_ID, protocolVersion: GATE2_ADAPTER_PROTOCOL_VERSION,
        agentClass: 'DKGAgent', catalogServiceStarted: true, startupRepair: null, peerId: 'peer',
        multiaddr: '/ip4/127.0.0.1/tcp/1234', processIdentity: { hostIdentity: 'host-a', pid: 101 },
        ...finalizedReady(finalizedMode.kind), ...change,
      };
      const child = spawnGate2HarnessAgentV1({
        role: 'receiver', runtimeManifestDigest: 'manifest', sourceCommit: 'source',
        repoRoot: process.cwd(), dataDir: 'data', registry, finalizedMode, eventTimeoutMs: 5000,
      }, spec => {
        // Substitute only the executable payload. Keep the launcher environment
        // and the real child's line parser, pending-event queue and validation.
        assert.deepEqual(JSON.parse(spec.env[key]!), finalizedMode);
        return { ...spec, args: ['-e',
          `console.log(${JSON.stringify(GATE2_AGENT_EVENT_PREFIX + JSON.stringify(event))})`] };
      });
      if (buffered) await child.tracked.closed;
      return child.waitForReady();
    }
    assert.equal((await ready({ kind: 'off' })).finalizedRuntimeKind, 'off');
    assert.equal((await ready(mode)).finalizedRuntimeKind, 'vm');
    for (const change of [
      { finalizedRuntimeKind: undefined }, { finalizedRuntimeKind: 'off' },
      { finalizedVmRuntime: false }, { role: 'author' }, { runtimeBuildManifestDigest: 'other' },
    ]) {
      for (const buffered of [false, true]) {
        await assert.rejects(ready(mode, change, buffered), /ready|finalized runtime/);
      }
    }
  } finally {
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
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
        dataDir: join(dir, finalizedMode.kind), finalizedMode, networkChainId: 'otp:20430',
      });
      const event = await child.waitForReady();
      assert.equal(event.finalizedRuntimeKind, finalizedMode.kind);
      assert.equal(event.finalizedVmRuntime, finalizedMode.kind === 'vm');
      await child.stop('stop-' + finalizedMode.kind);
    }
  } finally {
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => rm(dir, { recursive: true, force: true }));
  }
});
