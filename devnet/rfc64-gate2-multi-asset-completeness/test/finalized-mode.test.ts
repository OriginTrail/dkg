import { test } from 'node:test';
import assert from 'node:assert/strict';
import { finalizedReady, finalizedEnvironment, type FinalizedMode } from '../finalized-mode.ts';

import { parseFinalizedMode } from '../finalized-vm-harness-runtime.ts';
import { Gate2AgentChild } from '../agent-child.js';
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
    assert.deepEqual(parseFinalizedMode(env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG), { kind, config });
  }
});

test('rejects ambiguous, malformed and oversized inputs', () => {
  for (const input of [{}, { ...mode, kind: 'off' }, { ...mode, assets: [] },
    { ...mode, accessPolicy: undefined }, { ...mode, kind: 'unknown' }]) {
    assert.throws(() => parseFinalizedMode(JSON.stringify(input)));
  }
  assert.throws(() => parseFinalizedMode(' '.repeat(1_000_001)));
});

test('launch overrides inherited VM settings and validates the actual child ready event', async () => {
  const key = 'DKG_RFC64_GATE2_FINALIZED_VM_CONFIG';
  const inherited = process.env[key];
  process.env[key] = finalizedEnvironment(mode)[key];
  const registry = new ChildProcessRegistry();
  try {
    async function ready(finalizedMode: FinalizedMode, change: Record<string, unknown> = {}) {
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
      }, options => {
        // Substitute only the executable payload. Keep the launcher environment
        // and the real child's line parser, pending-event queue and validation.
        assert.deepEqual(JSON.parse(options.spawn.env[key]!), finalizedMode);
        return new Gate2AgentChild({
          ...options, spawn: { ...options.spawn, args: ['-e',
            `console.log(${JSON.stringify(GATE2_AGENT_EVENT_PREFIX + JSON.stringify(event))})`] },
        });
      });
      return child.waitFor('ready');
    }
    assert.equal((await ready({ kind: 'off' })).finalizedRuntimeKind, 'off');
    assert.equal((await ready(mode)).finalizedRuntimeKind, 'vm');
    for (const change of [
      { finalizedRuntimeKind: undefined }, { finalizedRuntimeKind: 'off' },
      { finalizedVmRuntime: false }, { role: 'author' }, { runtimeBuildManifestDigest: 'other' },
    ]) await assert.rejects(ready(mode, change), /ready|finalized runtime/);
  } finally {
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
    await registry.terminateAllThenCleanup(() => {});
  }
});
