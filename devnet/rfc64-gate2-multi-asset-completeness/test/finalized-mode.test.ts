import { id } from 'ethers';
import { spawn } from 'node:child_process';
import { Gate2AgentChild } from '../agent-child.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeLaunch, parseFinalizedMode, finalizedReady, finalizedEnvironment, type FinalizedMode } from '../finalized-mode.ts';
import { GATE2_CAPABILITIES, GATE2_ADAPTER_PROTOCOL_VERSION, GATE2_REAL_DKG_AGENT_ADAPTER_ID, GATE2_AGENT_EVENT_PREFIX } from '../model.js';
import { ChildProcessRegistry } from '../../rfc64-persistence-lifecycle/process-lifecycle.js';
import { mode } from './finalized-fixture.ts';

const wire = { ...mode, nameHash: id(mode.contextGraphId) };

test('public and private receiver inputs round trip through canonical validation', () => {
  for (const accessPolicy of [0, 1] as const) {
    const { kind, ...config } = { ...mode, accessPolicy };
    const env = finalizedEnvironment({ kind, ...config });
    assert.deepEqual(parseFinalizedMode(env.DKG_RFC64_GATE2_FINALIZED_VM_CONFIG), { ...wire, accessPolicy });
  }
});

test('legacy single assets default to public and multi-asset inputs retain each entry', () => {
  const base = { contextGraphId: wire.contextGraphId, onChainContextGraphId: wire.onChainContextGraphId, nameHash: wire.nameHash };
  const decode = (input: object) => decodeLaunch('receiver', JSON.stringify({ ...base, ...input }), 'otp:20430');
  assert.deepEqual(decode(mode.assets[0]), { ...wire, accessPolicy: 0 });
  const assets = [mode.assets[0], { ...mode.assets[0], kaId: '2', assertionRoot: '0x' + '34'.repeat(32) }];
  assert.deepEqual(decode({ accessPolicy: 1, assets }), { ...wire, assets });
});

test('only off launches choose a network and VM is receiver-only', () => {
  const vm = JSON.stringify(wire);
  assert.throws(() => decodeLaunch('author', vm), /receiver-only/);
  assert.throws(() => decodeLaunch('receiver', vm, 'otp:1'), /deployment/);
  assert.throws(() => decodeLaunch('receiver', JSON.stringify({ ...wire, networkChainId: 'otp:1' })), /pinned/);
  assert.deepEqual(decodeLaunch('receiver', vm, 'otp:20430'), wire);
  assert.deepEqual(decodeLaunch('author', undefined, 'otp:1'), { kind: 'off', networkChainId: 'otp:1' });
  assert.throws(() => decodeLaunch('author', JSON.stringify({ kind: 'off', networkChainId: 'otp:1' }), 'otp:2'));
});

test('rejects ambiguous, malformed and oversized inputs', () => {
  for (const input of [{}, { ...wire, kind: 'off' }, { ...wire, assets: [] },
    { ...wire, accessPolicy: undefined }, { ...wire, kind: 'unknown' },
    { ...wire, contextGraphId: 'wrong-name' },
    { ...wire, nameHash: wire.nameHash.toUpperCase() },
    { ...wire, nameHash: id('forged') },
    { ...wire, assets: Array(1025).fill(mode.assets[0]) },
    { ...wire, assets: [{ ...mode.assets[0], authorAddress: '0x' + '00'.repeat(20) }] }]) {
    assert.throws(() => parseFinalizedMode(JSON.stringify(input)));
  }
  const atLimit = JSON.stringify({ kind: 'off' }).padEnd(1_000_000);
  assert.deepEqual(parseFinalizedMode(atLimit), { kind: 'off' });
  assert.throws(() => parseFinalizedMode(atLimit + ' '), /Oversized finalized runtime mode/);
});

test('validates buffered and pending child startup handshakes', async () => {
  const registry = new ChildProcessRegistry();
  try {
    const capabilities = Object.fromEntries(GATE2_CAPABILITIES.map(key => [key, true]));
    async function ready(finalizedMode: FinalizedMode, change: Record<string, unknown> = {}, buffered = false) {
      const activeChainId = finalizedMode.kind === 'vm' ? 'otp:20430' : finalizedMode.networkChainId ?? null;
      const event = {
        capabilities, activeChainId,
        event: 'ready', role: 'receiver', runtimeBuildManifestDigest: 'manifest',
        processId: 101,
        adapterId: GATE2_REAL_DKG_AGENT_ADAPTER_ID, protocolVersion: GATE2_ADAPTER_PROTOCOL_VERSION,
        agentClass: 'DKGAgent', catalogServiceStarted: true, startupRepair: null, peerId: 'peer',
        multiaddr: '/ip4/127.0.0.1/tcp/1234', processIdentity: { hostIdentity: 'host-a', pid: 101 },
        ...finalizedReady(finalizedMode.kind), ...change,
      };
      const child = new Gate2AgentChild({
        registry, role: 'receiver', runtimeManifestDigest: 'manifest',
        expectedKind: finalizedMode.kind, eventTimeoutMs: 5000,
        expectedChainId: activeChainId,
        child: spawn(process.execPath, ['-e', `console.log(${JSON.stringify(GATE2_AGENT_EVENT_PREFIX + JSON.stringify(event))})`]),
      });
      if (buffered) await child.tracked.closed;
      return child.waitForReady();
    }
    for (const buffered of [false, true]) {
      assert.equal((await ready({ kind: 'off' }, {}, buffered)).finalizedRuntimeKind, 'off');
      assert.equal((await ready(mode, {}, buffered)).finalizedRuntimeKind, 'vm');
      const partial = await ready(mode, { capabilities: { ...capabilities, announce: false } }, buffered);
      assert.equal(partial.capabilities.announce, false);
      for (const [change, error] of [
        [{ capabilities: undefined }, /Invalid ready capabilities/],
        [{ capabilities: { ...capabilities, publishGenesis: 'yes' } }, /Invalid ready capabilities/],
        [{ capabilities: { ...capabilities, publishGenesis: undefined } }, /Invalid ready capabilities/],
        [{ activeChainId: null }, /active chain ID/],
        [{ finalizedRuntimeKind: undefined }, /Expected finalized runtime vm in adapter ready event/],
        [{ finalizedRuntimeKind: 'off' }, /Expected finalized runtime vm in adapter ready event/],
        [{ finalizedVmRuntime: false }, /Expected finalized runtime vm in adapter ready event/],
        [{ role: 'author' }, /ready role differs from expected/],
        [{ runtimeBuildManifestDigest: 'other' }, /ready runtime manifest differs from expected/],
        [{ catalogServiceStarted: false }, /ready catalog service differs from expected/],
        [{ initialChainPoll: 'off' }, /Expected finalized runtime vm in adapter ready event/],
      ] as const) await assert.rejects(ready(mode, change, buffered), error);
      await assert.rejects(ready({ kind: 'off' }, finalizedReady('vm'), buffered),
        /Expected finalized runtime off in adapter ready event/);
    }
  } finally {
    await registry.terminateAllThenCleanup(() => {});
  }
});
